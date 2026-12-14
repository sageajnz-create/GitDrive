import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  api,
  newTransferId,
  onCloseRequested,
  onLaunchAction,
  onTransferProgress,
  type DevicePoll,
  type DeviceStart,
  type Entry,
  type LaunchPayload,
  type Preview,
  type Repo,
  type SearchItem,
  type TransferProgress,
  type UserInfo,
} from "./api";

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function esc(s: string | null | undefined): string {
  // Defensive: a missing field must render as empty, never throw and
  // freeze the whole view mid-render.
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

const isAndroid = /Android/i.test(navigator.userAgent);

function baseName(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  const raw = parts.length ? parts[parts.length - 1] : p;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

type FileCat = "folder" | "repo" | "image" | "video" | "audio" | "pdf" | "doc" | "sheet" | "pres" | "code" | "zip" | "text" | "file";
function catOf(name: string): FileCat {
  const e = extOf(name);
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg"].includes(e)) return "image";
  if (["mp4", "mov", "mkv", "webm", "avi"].includes(e)) return "video";
  if (["mp3", "wav", "flac", "ogg", "m4a"].includes(e)) return "audio";
  if (e === "pdf") return "pdf";
  if (["doc", "docx", "odt", "rtf"].includes(e)) return "doc";
  if (["xls", "xlsx", "csv", "ods"].includes(e)) return "sheet";
  if (["ppt", "pptx", "odp"].includes(e)) return "pres";
  if (["zip", "tar", "gz", "rar", "7z", "bz2", "xz"].includes(e)) return "zip";
  if (["ts", "tsx", "js", "jsx", "py", "rb", "go", "rs", "java", "c", "cpp", "h", "hpp", "cs", "css", "scss", "html", "htm", "json", "xml", "sh", "ps1", "sql", "vue", "php"].includes(e)) return "code";
  if (["txt", "md", "log", "yml", "yaml", "toml", "ini"].includes(e)) return "text";
  return "file";
}

// ---------------------------------------------------------------------------
// Icons (inline SVG, stroke style)
// ---------------------------------------------------------------------------

const P: Record<string, string> = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/>',
  star: '<path d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m17 8-5-5-5 5"/><path d="M12 3v12"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>',
  edit: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  chevR: '<path d="m9 18 6-6-6-6"/>',
  chevD: '<path d="m6 9 6 6 6-6"/>',
  dots: '<circle cx="12" cy="5" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="19" r="1.6" fill="currentColor" stroke="none"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1.3" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.3" fill="currentColor" stroke="none"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  external: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  branch: '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="7" r="2.5"/><path d="M6 7.5v9"/><path d="M18 9.5c0 5-6 4.5-9 6.5"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a15 15 0 0 1 0 18 15 15 0 0 1 0-18z"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
  folderPlus: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/><path d="M12 10v6M9 13h6"/>',
  filePlus: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M12 18v-6M9 15h6"/>',
  alert: '<path d="m10.3 3.9-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3l-8-14a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  video: '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="m10 9 5 3-5 3z"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
  lines: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h6"/>',
  layers: '<path d="m12 2 9 5-9 5-9-5z"/><path d="m3 12 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
  minus: '<path d="M5 12h14"/>',
  square: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
  restore: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
};

function icon(name: string, size = 18): string {
  const body = P[name] ?? P.file;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

function folderSvg(size: number): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/></svg>`;
}

function driveLogo(size = 30): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#34a853" d="M15.4 4h17.2L44 24.6 39.2 33.6 26.4 10.2z" transform="translate(-3.4 0) scale(.94)"/>
    <path fill="#fbbc04" d="M6.6 35.4 17 17.6l5.2 9-9.9 17.1z" transform="translate(1.5 -2) scale(.94)"/>
    <path fill="#4285f4" d="M13.3 43.7h21.4l4.7-8.3H8.6z" transform="translate(1.5 -2) scale(.94)"/>
  </svg>`;
}

function githubMark(size = 20): string {
  return `<svg class="github-mark" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>`;
}

function fileBadge(name: string, px: number): string {
  const cat = catOf(name);
  if (cat === "folder") return `<span class="fic fic-folder">${folderSvg(px)}</span>`;
  if (cat === "repo") return `<span class="fic fic-repo">${icon("book", px)}</span>`;
  const label: Partial<Record<FileCat, string>> = { pdf: "PDF", doc: "DOC", sheet: "XLS", pres: "PPT", zip: "ZIP", code: "</>" };
  if (label[cat]) {
    const fs = Math.max(8, Math.round(px * 0.42));
    return `<span class="fic fic-${cat}" style="width:${px + 8}px;height:${px + 8}px;font-size:${fs}px;font-weight:800">${label[cat]}</span>`;
  }
  const ic = cat === "image" ? "image" : cat === "video" ? "video" : cat === "audio" ? "music" : cat === "text" ? "lines" : "file";
  return `<span class="fic fic-${cat}" style="width:${px + 8}px;height:${px + 8}px">${icon(ic, px)}</span>`;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type View = "drive" | "starred" | "recent" | "settings";
type SortBy = "name" | "updated" | "size" | "type";
type DetailsSel = { kind: "repo"; repo: Repo } | { kind: "entry"; entry: Entry };

interface RecentItem {
  owner: string;
  repo: string;
  path: string;
  type: "file" | "dir" | "repo";
  name: string;
  ts: number;
}

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function saveJson(key: string, v: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

const state = {
  user: null as UserInfo | null,
  view: "drive" as View,
  repos: [] as Repo[],
  reposLoaded: false,
  reposError: null as string | null,
  starred: [] as Repo[],
  starredLoaded: false,
  starredError: null as string | null,
  loadingRepos: false,
  currentRepo: null as Repo | null,
  currentPath: "",
  branch: null as string | null,
  branches: [] as string[],
  entries: [] as Entry[],
  entriesError: null as string | null,
  loadingEntries: false,
  viewMode: (loadJson<string>("gitdrive:viewmode", "grid") === "list" ? "list" : "grid") as "grid" | "list",
  sortBy: loadJson<SortBy>("gitdrive:sort", "name"),
  query: "",
  codeResults: null as SearchItem[] | null,
  selected: new Set<string>(),
  details: null as DetailsSel | null,
  recent: loadJson<RecentItem[]>("gitdrive:recent", []),
  previewCache: new Map<string, Preview>(),
  tokenScopes: "",
};

let entriesSeq = 0;
let codeSeq = 0;
let searchTimer: number | undefined;

// ---------------------------------------------------------------------------
// Transfers & toasts
// ---------------------------------------------------------------------------

interface TransferState {
  id: string;
  label: string;
  file: string;
  done: number;
  total: number;
  percent: number;
  phase: string;
  status: "active" | "done" | "failed";
}
const transfers = new Map<string, TransferState>();

function renderTransfers() {
  const root = document.getElementById("transfers-root");
  if (!root) return;
  if (transfers.size === 0) {
    root.innerHTML = "";
    return;
  }
  const items = [...transfers.values()]
    .map(
      (t) => `
      <div class="transfer ${t.status === "done" ? "done" : t.status === "failed" ? "failed" : ""}">
        <div class="t-label">${esc(t.label)}</div>
        <div class="t-file">${esc(t.file)}</div>
        <div class="bar"><div class="fill" style="width:${t.percent}%"></div></div>
        <div class="t-meta"><span>${esc(t.phase)}</span><span>${t.total > 0 ? `${fmtBytes(t.done)} / ${fmtBytes(t.total)} · ` : ""}${t.percent}%</span></div>
      </div>`,
    )
    .join("");
  root.innerHTML = `
    <div class="transfers">
      <div class="transfers-head"><span>Transfers</span><button class="icon-btn small" id="transfers-close" title="Clear finished">${icon("x", 16)}</button></div>
      ${items}
    </div>`;
  document.getElementById("transfers-close")?.addEventListener("click", () => {
    for (const [id, t] of transfers) if (t.status !== "active") transfers.delete(id);
    renderTransfers();
  });
}

function upsertTransfer(p: TransferProgress) {
  const existing = transfers.get(p.id);
  transfers.set(p.id, {
    id: p.id,
    label: p.label,
    file: p.file,
    done: p.done,
    total: p.total,
    percent: p.percent,
    phase: p.phase,
    status: p.phase === "done" ? "done" : (existing?.status === "failed" ? "failed" : "active"),
  });
  renderTransfers();
  if (p.phase === "done") {
    const id = p.id;
    window.setTimeout(() => {
      const t = transfers.get(id);
      if (t && t.status === "done") {
        transfers.delete(id);
        renderTransfers();
      }
    }, 6000);
  }
}

function toast(msg: string, kind: "info" | "error" | "success" = "info") {
  const root = document.getElementById("toasts-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = `toast ${kind === "info" ? "" : kind}`;
  el.innerHTML = `${icon(kind === "error" ? "alert" : kind === "success" ? "check" : "info", 17)}<span>${esc(msg)}</span>`;
  el.addEventListener("click", () => el.remove());
  root.appendChild(el);
  window.setTimeout(() => el.remove(), kind === "error" ? 9000 : 5000);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s. Check your connection, then try again.`));
    }, ms);
    p.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        window.clearTimeout(timer);
        reject(e);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// Menus & modals
// ---------------------------------------------------------------------------

function closeMenu() {
  document.getElementById("menu-root")?.replaceChildren();
}

interface MenuItemDef {
  label: string;
  icon: string;
  danger?: boolean;
  sep?: boolean;
}

function showMenu(x: number, y: number, items: MenuItemDef[], onPick: (label: string) => void) {
  closeMenu();
  const root = document.getElementById("menu-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = "menu";
  el.style.left = `${Math.min(x, window.innerWidth - 230)}px`;
  el.style.top = `${Math.min(y, window.innerHeight - items.length * 38 - 30)}px`;
  el.innerHTML = items
    .map((it) =>
      it.sep
        ? `<div class="menu-sep"></div>`
        : `<button class="menu-item ${it.danger ? "danger" : ""}" data-label="${esc(it.label)}">${icon(it.icon, 17)}<span>${esc(it.label)}</span></button>`,
    )
    .join("");
  el.querySelectorAll<HTMLButtonElement>("[data-label]").forEach((b) => {
    b.addEventListener("click", () => {
      closeMenu();
      onPick(b.dataset.label ?? "");
    });
  });
  root.appendChild(el);
}

function openModal(html: string, wide = false): HTMLElement {
  const root = document.getElementById("modal-root");
  if (!root) throw new Error("modal root missing");
  root.innerHTML = `<div class="overlay"><div class="modal ${wide ? "wide" : ""}" role="dialog">${html}</div></div>`;
  const overlay = root.firstElementChild as HTMLElement;
  overlay.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) closeModal();
  });
  return overlay.querySelector(".modal") as HTMLElement;
}
let modalDismiss: (() => void) | null = null;

function closeModal() {
  document.getElementById("modal-root")?.replaceChildren();
  if (modalDismiss) {
    const cb = modalDismiss;
    modalDismiss = null;
    cb();
  }
}

function confirmDialog(opts: {
  title: string;
  body: string;
  confirmLabel?: string;
  danger?: boolean;
  warn?: string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const modal = openModal(`
      <div class="modal-head"><h2>${esc(opts.title)}</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
      <div class="modal-body">
        ${opts.warn ? `<div class="warn-box">${opts.warn}</div>` : ""}
        <p class="body-text">${esc(opts.body)}</p>
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-x>Cancel</button>
        <button class="btn ${opts.danger ? "danger" : "primary"}" data-ok>${esc(opts.confirmLabel ?? "Confirm")}</button>
      </div>`);
    const done = (v: boolean) => {
      resolve(v);
      closeModal();
    };
    modalDismiss = () => done(false);
    modal.querySelector("[data-ok]")?.addEventListener("click", () => done(true));
    modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => done(false)));
  });
}

function promptDialog(opts: {
  title: string;
  label: string;
  initial?: string;
  hint?: string;
  confirmLabel?: string;
}): Promise<string | null> {
  return new Promise((resolve) => {
    const modal = openModal(`
      <div class="modal-head"><h2>${esc(opts.title)}</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
      <form>
        <div class="modal-body">
          <div class="field">
            <label>${esc(opts.label)}</label>
            <input class="input" id="prompt-input" value="${esc(opts.initial ?? "")}" autocomplete="off" spellcheck="false" />
            ${opts.hint ? `<div class="hint">${esc(opts.hint)}</div>` : ""}
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn ghost" data-x>Cancel</button>
          <button type="submit" class="btn primary">${esc(opts.confirmLabel ?? "Save")}</button>
        </div>
      </form>`);
    const input = modal.querySelector<HTMLInputElement>("#prompt-input");
    const done = (v: string | null) => {
      resolve(v);
      closeModal();
    };
    modalDismiss = () => done(null);
    input?.focus();
    input?.select();
    modal.querySelector("form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      done(input?.value.trim() ?? "");
    });
    modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => done(null)));
  });
}

// ---------------------------------------------------------------------------
// Recent items
// ---------------------------------------------------------------------------

function pushRecent(item: Omit<RecentItem, "ts">) {
  const key = (r: RecentItem) => `${r.owner}/${r.repo}:${r.type}:${r.path}`;
  state.recent = [
    { ...item, ts: Date.now() },
    ...state.recent.filter((r) => key(r) !== key(item as RecentItem)),
  ].slice(0, 30);
  saveJson("gitdrive:recent", state.recent);
}

// ---------------------------------------------------------------------------
// Sorting / filtering
// ---------------------------------------------------------------------------

function sortedEntries(list: Entry[]): Entry[] {
  const arr = [...list];
  arr.sort((a, b) => {
    if (a.type !== b.type) return a.type === "dir" ? -1 : 1;
    switch (state.sortBy) {
      case "size":
        return b.size - a.size;
      case "type": {
        const c = catOf(a.name).localeCompare(catOf(b.name));
        return c !== 0 ? c : a.name.localeCompare(b.name);
      }
      default:
        return a.name.localeCompare(b.name);
    }
  });
  return arr;
}

function sortedRepos(list: Repo[]): Repo[] {
  const arr = [...list];
  arr.sort((a, b) => {
    switch (state.sortBy) {
      case "size":
        return b.sizeKb - a.sizeKb;
      case "updated":
        return (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
      case "type":
        return (a.language ?? "~").localeCompare(b.language ?? "~");
      default:
        return a.name.localeCompare(b.name);
    }
  });
  return arr;
}

function filterByQuery<T>(list: T[], hay: (x: T) => string): T[] {
  const q = state.query.trim().toLowerCase();
  if (!q) return list;
  return list.filter((x) => hay(x).toLowerCase().includes(q));
}

// ---------------------------------------------------------------------------
// Window behaviour: custom titlebar, tray, close/minimize preferences
// ---------------------------------------------------------------------------

function getMinBehavior(): string {
  return loadJson<string>("gitdrive:min-behavior", "tray");
}
function getCloseBehavior(): string {
  return loadJson<string>("gitdrive:close-behavior", "ask");
}

function titlebarHtml(): string {
  return `
    <div class="titlebar" data-tauri-drag-region>
      ${driveLogo(17)}
      <span class="tb-title">GitDrive</span>
      <div class="win-btns">
        <button class="win-btn" data-win="minimize" title="Minimize">${icon("minus", 15)}</button>
        <button class="win-btn" data-win="maximize" title="Maximize / restore"><span id="win-max-icon">${icon("square", 13)}</span></button>
        <button class="win-btn close" data-win="close" title="Close">${icon("x", 16)}</button>
      </div>
    </div>`;
}

async function updateMaximizeIcon() {
  const span = el("win-max-icon");
  if (!span) return;
  try {
    const max = await getCurrentWindow().isMaximized();
    span.innerHTML = icon(max ? "restore" : "square", 13);
  } catch {
    /* window API unavailable */
  }
}

async function decideClose() {
  const behavior = getCloseBehavior();
  if (behavior === "tray") {
    await getCurrentWindow().hide();
    return;
  }
  if (behavior === "quit") {
    await api.quitApp();
    return;
  }
  const modal = openModal(`
    <div class="modal-head"><h2>Close GitDrive?</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
    <div class="modal-body">
      <p class="body-text">You can hide GitDrive to the system tray (it keeps running in the background — click its tray icon to bring it back), or quit it completely.</p>
      <label class="switch-row" id="close-remember-row">
        <span class="sw-text"><b>Don't ask again</b><span>Remember this choice (change it anytime in Settings)</span></span>
        <span class="switch" id="close-remember-sw"></span>
      </label>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-x>Cancel</button>
      <button class="btn danger" id="close-quit">${icon("x", 16)} Quit</button>
      <button class="btn primary" id="close-tray">${icon("check", 16)} Hide to tray</button>
    </div>`);
  let remember = false;
  let finished = false;
  const done = (action: "tray" | "quit" | "cancel") => {
    if (finished) return;
    finished = true;
    modalDismiss = null;
    closeModal();
    if (action === "cancel") return;
    if (remember) saveJson("gitdrive:close-behavior", action);
    if (action === "tray") void getCurrentWindow().hide();
    else void api.quitApp();
  };
  modalDismiss = () => done("cancel");
  modal.querySelector("#close-remember-row")?.addEventListener("click", () => {
    remember = !remember;
    modal.querySelector("#close-remember-sw")?.classList.toggle("on", remember);
  });
  modal.querySelector("#close-tray")?.addEventListener("click", () => done("tray"));
  modal.querySelector("#close-quit")?.addEventListener("click", () => done("quit"));
  modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => done("cancel")));
}

function initWindowControls() {
  document.addEventListener("click", async (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-win]");
    if (!btn) return;
    const win = getCurrentWindow();
    try {
      if (btn.dataset.win === "minimize") {
        if (getMinBehavior() === "tray") await win.hide();
        else await win.minimize();
      } else if (btn.dataset.win === "maximize") {
        await win.toggleMaximize();
        await updateMaximizeIcon();
      } else if (btn.dataset.win === "close") {
        await win.close();
      }
    } catch (err) {
      console.error("[GitDrive] window control failed:", err);
    }
  });
  void getCurrentWindow()
    .onResized(() => void updateMaximizeIcon())
    .catch(() => {});
  void onCloseRequested(() => void decideClose());
}

// ---------------------------------------------------------------------------
// Shell rendering
// ---------------------------------------------------------------------------

function el(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function buildShell() {
  const app = el("app");
  if (!app) return;
  const u = state.user;
  app.innerHTML = `
    ${titlebarHtml()}
    <header class="topbar">
      <div class="brand">${driveLogo(30)}<span>Git<span class="accent">Drive</span></span><small>TAURI</small></div>
      <div class="searchbox">
        ${icon("search", 18)}
        <input id="search-input" type="text" placeholder="Search repositories and files…" autocomplete="off" spellcheck="false" />
        <button class="icon-btn small" id="search-clear" title="Clear search" style="display:none">${icon("x", 15)}</button>
      </div>
      <div class="tb-right">
        <button class="icon-btn" id="btn-settings" title="Settings">${icon("settings", 20)}</button>
        <button class="user-chip" id="user-chip" title="Account">
          ${u?.avatarUrl ? `<img class="avatar" src="${esc(u.avatarUrl)}" alt="" />` : `<span class="avatar-fallback">${esc((u?.login ?? "?").slice(0, 1).toUpperCase())}</span>`}
          <span class="uname">${esc(u?.login ?? "")}</span>
        </button>
      </div>
    </header>
    <div class="layout">
      <aside class="sidebar" id="sidebar"></aside>
      <div class="content-wrap" id="content-wrap">
        <div id="crumbs"></div>
        <div id="viewbar"></div>
        <main class="content" id="content"></main>
      </div>
      <aside class="details" id="details" hidden></aside>
    </div>`;

  const search = el("search-input") as HTMLInputElement | null;
  search?.addEventListener("input", () => {
    state.query = search.value;
    const clear = el("search-clear");
    if (clear) clear.style.display = state.query ? "inline-flex" : "none";
    window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      void runCodeSearch();
    }, 450);
    renderContent();
  });
  el("search-clear")?.addEventListener("click", () => {
    if (search) search.value = "";
    state.query = "";
    state.codeResults = null;
    const clear = el("search-clear");
    if (clear) clear.style.display = "none";
    renderContent();
    search?.focus();
  });
  el("btn-settings")?.addEventListener("click", () => goView("settings"));
  el("user-chip")?.addEventListener("click", (e) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    showMenu(r.left, r.bottom + 6, [
      { label: "Open GitHub profile", icon: "external" },
      { label: "Settings", icon: "settings" },
      { sep: true, label: "", icon: "" },
      { label: "Sign out", icon: "logout", danger: true },
    ], (label) => {
      if (label === "Open GitHub profile" && state.user) void openUrl(state.user.htmlUrl);
      if (label === "Settings") goView("settings");
      if (label === "Sign out") void signOut();
    });
  });

  renderSidebar();
  renderCrumbsViewbar();
  renderContent();
  attachContentEvents();
  void updateMaximizeIcon();
  void api
    .authScopes()
    .then((s) => {
      state.tokenScopes = s;
    })
    .catch(() => {});
}

async function signOut() {
  const ok = await confirmDialog({
    title: "Sign out?",
    body: "Your GitHub token will be removed from the system credential store on this computer. Your repositories are untouched.",
    confirmLabel: "Sign out",
  });
  if (!ok) return;
  await api.clearToken();
  state.user = null;
  state.previewCache.clear();
  buildLogin();
}

function renderSidebar() {
  const sb = el("sidebar");
  if (!sb) return;
  const pinned = state.reposLoaded ? [...state.repos].sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")).slice(0, 6) : [];
  const totalBytes = state.repos.reduce((s, r) => s + r.sizeKb * 1024, 0);
  const pct = Math.min(100, (totalBytes / (10 * 1024 * 1024 * 1024)) * 100);
  const nav = (view: View, label: string, ic: string, count?: number) => `
    <button class="nav-item ${(view === "drive" ? state.view === "drive" : state.view === view && !state.currentRepo) ? "active" : ""}" data-nav="${view}">
      ${icon(ic, 19)}<span>${label}</span>${count !== undefined ? `<span class="count">${count}</span>` : ""}
    </button>`;
  sb.innerHTML = `
    <div class="new-btn-wrap">
      <button class="btn-new" id="btn-new">${icon("plus", 22)}<span>New</span>${icon("chevD", 16)}</button>
    </div>
    ${nav("drive", "My Drive", "layers", state.reposLoaded ? state.repos.length : undefined)}
    ${nav("starred", "Starred", "star", state.starredLoaded ? state.starred.length : undefined)}
    ${nav("recent", "Recent", "clock", state.recent.length || undefined)}
    <div class="side-label">Repositories</div>
    ${pinned.map((r) => `<button class="side-repo" data-repo="${esc(r.fullName)}">${icon("book", 15)}<span>${esc(r.name)}</span></button>`).join("")}
    ${state.reposLoaded && pinned.length === 0 ? `<div class="small muted" style="padding:4px 14px">No repositories yet</div>` : ""}
    <div class="storage-box">
      <div class="s-title">Storage</div>
      <div class="s-sub">${state.reposLoaded ? `${fmtBytes(totalBytes)} in ${state.repos.length} repositor${state.repos.length === 1 ? "y" : "ies"} (approx., excludes LFS objects)` : "Sign in to see usage."}</div>
      <div class="storage-bar"><div class="fill" style="width:${pct}%"></div></div>
      <div class="s-sub">Files ≥ 25 MB are stored with Git LFS.</div>
    </div>
    <div class="side-links">
      <button data-nav="settings">${icon("settings", 16)} Settings &amp; token</button>
      <button id="side-token-help">${icon("info", 16)} Token help</button>
    </div>`;

  el("btn-new")?.addEventListener("click", (e) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const items: MenuItemDef[] = [
      { label: "New folder", icon: "folderPlus" },
      { label: "File upload", icon: "filePlus" },
      // The Android system picker has no folder mode; upload files instead.
      ...(isAndroid ? [] : [{ label: "Folder upload", icon: "upload" } as MenuItemDef]),
      { sep: true, label: "", icon: "" },
      { label: "New repository", icon: "book" },
    ];
    showMenu(r.left + 6, r.bottom + 6, items, (label) => {
      if (label === "New folder") void createFolderFlow();
      if (label === "File upload") void uploadFilesFlow();
      if (label === "Folder upload") void uploadFolderPrompt();
      if (label === "New repository") createRepoModal();
    });
  });
  sb.querySelectorAll<HTMLElement>("[data-nav]").forEach((b) =>
    b.addEventListener("click", () => goView(b.dataset.nav as View)),
  );
  sb.querySelectorAll<HTMLElement>("[data-repo]").forEach((b) =>
    b.addEventListener("click", () => {
      const repo = state.repos.find((r) => r.fullName === b.dataset.repo);
      if (repo) openRepo(repo);
    }),
  );
  el("side-token-help")?.addEventListener("click", () => {
    tokenHelpModal();
  });
}

function tokenHelpModal() {
  const modal = openModal(`
    <div class="modal-head"><h2>GitHub personal access token</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
    <div class="modal-body">
      <p class="body-text">GitDrive talks to GitHub with your own token. It is stored only in the system credential store for your user account.</p>
      <ul class="scope-list">
        <li>${icon("check", 16)}<span><b>Classic token:</b> enable <code>repo</code> (read/write code, contents, LFS), <code>read:user</code>, and <code>delete_repo</code> if you want to delete repositories from GitDrive.</span></li>
        <li>${icon("check", 16)}<span><b>Fine-grained token:</b> grant Contents, Metadata, Administration (create/delete repos), and Code search where available.</span></li>
        <li>${icon("check", 16)}<span>Use an expiration you are comfortable with, and revoke the token on GitHub to sign GitDrive out everywhere.</span></li>
      </ul>
    </div>
    <div class="modal-foot">
      <button class="btn ghost" data-x>Close</button>
      <button class="btn primary" id="tok-open">Create token on GitHub</button>
    </div>`);
  modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", closeModal));
  modal.querySelector("#tok-open")?.addEventListener("click", () => {
    void openUrl("https://github.com/settings/tokens/new?description=GitDrive&scopes=repo,read:user");
  });
}

// ---------------------------------------------------------------------------
// Crumbs & viewbar
// ---------------------------------------------------------------------------

function renderCrumbsViewbar() {
  const crumbs = el("crumbs");
  const viewbar = el("viewbar");
  if (!crumbs || !viewbar) return;

  const viewTitles: Record<View, string> = { drive: "My Drive", starred: "Starred", recent: "Recent", settings: "Settings" };

  if (!state.currentRepo) {
    crumbs.innerHTML = `<div class="crumbs"><span class="crumb last">${esc(viewTitles[state.view])}</span></div>`;
  } else {
    const segs = state.currentPath ? state.currentPath.split("/") : [];
    const crumbEls = [
      `<button class="crumb" data-crumb="root">${driveLogo(20)}<span>My Drive</span></button>`,
      `<button class="crumb ${segs.length === 0 ? "last" : ""}" data-crumb="repo">${esc(state.currentRepo.name)}</button>`,
    ];
    segs.forEach((s, i) => {
      crumbEls.push(`<span class="crumb-sep">${icon("chevR", 16)}</span>`);
      const p = segs.slice(0, i + 1).join("/");
      crumbEls.push(`<button class="crumb ${i === segs.length - 1 ? "last" : ""}" data-crumb-path="${esc(p)}">${esc(s)}</button>`);
    });
    crumbs.innerHTML = `<div class="crumbs">${crumbEls.join("")}</div>`;
  }

  if (state.view === "settings" && !state.currentRepo) {
    viewbar.innerHTML = "";
    return;
  }

  const selCount = state.selected.size;
  const sortOpts = (["name", "updated", "size", "type"] as SortBy[])
    .map((s) => `<option value="${s}" ${state.sortBy === s ? "selected" : ""}>${s === "name" ? "Name" : s === "updated" ? "Last updated" : s === "size" ? "Size" : "Kind"}</option>`)
    .join("");

  viewbar.innerHTML = `
    <div class="viewbar">
      <div class="selbar ${selCount > 0 ? "show" : ""}">
        <span>${selCount} selected</span>
        <button class="icon-btn small" data-act="sel-download" title="Download selected">${icon("download", 16)}</button>
        <button class="icon-btn small" data-act="sel-delete" title="Delete selected">${icon("trash", 16)}</button>
        <button class="icon-btn small" data-act="sel-clear" title="Clear selection">${icon("x", 16)}</button>
      </div>
      ${state.currentRepo ? `<button class="branch-pill" data-act="branch" title="Switch branch">${icon("branch", 15)}<span>${esc(state.branch ?? state.currentRepo.defaultBranch)}</span>${icon("chevD", 14)}</button>` : ""}
      <span class="muted small" id="viewbar-count"></span>
      <div class="spacer"></div>
      <select class="select" id="sort-select" title="Sort">${sortOpts}</select>
      <button class="icon-btn ${state.viewMode === "grid" ? "active" : ""}" data-act="view-grid" title="Grid view">${icon("grid", 18)}</button>
      <button class="icon-btn ${state.viewMode === "list" ? "active" : ""}" data-act="view-list" title="List view">${icon("list", 18)}</button>
    </div>`;

  crumbs.querySelectorAll<HTMLElement>("[data-crumb]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.crumb === "root") exitRepo();
      else navigateTo("");
    }),
  );
  crumbs.querySelectorAll<HTMLElement>("[data-crumb-path]").forEach((b) =>
    b.addEventListener("click", () => navigateTo(b.dataset.crumbPath ?? "")),
  );

  const sortSel = el("sort-select") as HTMLSelectElement | null;
  sortSel?.addEventListener("change", () => {
    state.sortBy = sortSel.value as SortBy;
    saveJson("gitdrive:sort", state.sortBy);
    renderContent();
  });

  viewbar.querySelectorAll<HTMLElement>("[data-act]").forEach((b) =>
    b.addEventListener("click", () => {
      const act = b.dataset.act;
      if (act === "view-grid" || act === "view-list") {
        state.viewMode = act === "view-grid" ? "grid" : "list";
        saveJson("gitdrive:viewmode", state.viewMode);
        renderCrumbsViewbar();
        renderContent();
      }
      if (act === "branch") openBranchMenu(b);
      if (act === "sel-clear") {
        state.selected.clear();
        renderCrumbsViewbar();
        renderContent();
      }
      if (act === "sel-download") void downloadSelected();
      if (act === "sel-delete") void deleteSelected();
    }),
  );
}

function openBranchMenu(anchor: HTMLElement) {
  if (!state.currentRepo) return;
  const r = anchor.getBoundingClientRect();
  const current = state.branch ?? state.currentRepo.defaultBranch;
  const items: MenuItemDef[] = state.branches.length
    ? state.branches.map((b) => ({ label: b === current ? `✓ ${b}` : b, icon: "branch" }))
    : [{ label: current, icon: "branch" }];
  showMenu(r.left, r.bottom + 6, items, (label) => {
    const name = label.replace(/^✓\s*/, "");
    if (name !== current) {
      state.branch = name;
      state.selected.clear();
      state.details = null;
      state.previewCache.clear();
      saveLastContext();
      renderDetails();
      renderCrumbsViewbar();
      void loadEntries();
    }
  });
}

// ---------------------------------------------------------------------------
// Content rendering
// ---------------------------------------------------------------------------

function repoCard(r: Repo): string {
  const sel = state.selected.has(r.fullName);
  return `
  <article class="card ${sel ? "selected" : ""}" data-kind="repo" data-full="${esc(r.fullName)}" tabindex="0">
    <div class="card-thumb tint-repo">
      <span class="thumb-fill">${r.private ? icon("lock", 44) : icon("book", 44)}</span>
      <span class="card-check" data-check>${icon("check", 12)}</span>
      <button class="icon-btn small card-menu-btn" data-act="menu" title="More actions">${icon("dots", 18)}</button>
    </div>
    <div class="card-meta">
      <div class="card-name"><span>${esc(r.name)}</span>${r.archived ? `<span class="chip chip-pub">archived</span>` : ""}</div>
      <div class="card-sub">${esc(r.owner)} · updated ${fmtDate(r.updatedAt)} · ${fmtBytes(r.sizeKb * 1024)}</div>
      <div class="card-chips">
        <span class="chip ${r.private ? "chip-priv" : "chip-pub"}">${r.private ? "Private" : "Public"}</span>
        ${r.language ? `<span class="chip chip-lang">${esc(r.language)}</span>` : ""}
      </div>
    </div>
  </article>`;
}

function entryCard(e: Entry): string {
  const sel = state.selected.has(e.path);
  const cat = e.type === "dir" ? "folder" : catOf(e.name);
  const thumbInner =
    e.type === "dir"
      ? `<span class="fic fic-folder">${folderSvg(52)}</span>`
      : cat === "image"
        ? `<span class="thumb-fill-inner">${fileBadge(e.name, 30)}</span>`
        : fileBadge(e.name, 38);
  return `
  <article class="card ${sel ? "selected" : ""}" data-kind="entry" data-path="${esc(e.path)}" tabindex="0">
    <div class="card-thumb ${e.type === "dir" ? "tint-folder" : ""}" ${cat === "image" && e.type === "file" ? `data-thumb="${esc(e.path)}"` : ""}>
      ${thumbInner}
      <span class="card-check" data-check>${icon("check", 12)}</span>
      <button class="icon-btn small card-menu-btn" data-act="menu" title="More actions">${icon("dots", 18)}</button>
    </div>
    <div class="card-meta">
      <div class="card-name"><span style="overflow:hidden;text-overflow:ellipsis">${esc(e.name)}</span>${e.isLfs ? `<span class="chip chip-lfs">LFS</span>` : ""}</div>
      <div class="card-sub">${e.type === "dir" ? "Folder" : `${esc(extOf(e.name).toUpperCase() || "File")} · ${fmtBytes(e.size)}`}</div>
    </div>
  </article>`;
}

function repoRow(r: Repo): string {
  const sel = state.selected.has(r.fullName);
  return `
  <div class="trow ${sel ? "selected" : ""}" data-kind="repo" data-full="${esc(r.fullName)}">
    <span class="row-check" data-check>${sel ? icon("check", 12) : ""}</span>
    <span class="nm"><span class="fic fic-repo">${icon("book", 20)}</span><span class="tname">${esc(r.name)}</span>${r.private ? `<span class="chip chip-priv">${icon("lock", 10)} Private</span>` : ""}</span>
    <span class="muted">${esc(r.owner)}</span>
    <span class="muted">${fmtDate(r.updatedAt)}</span>
    <span class="muted">${fmtBytes(r.sizeKb * 1024)}</span>
    <button class="icon-btn small" data-act="menu" title="More actions">${icon("dots", 18)}</button>
  </div>`;
}

function entryRow(e: Entry): string {
  const sel = state.selected.has(e.path);
  const typeLabel = e.type === "dir" ? "Folder" : `${extOf(e.name).toUpperCase() || "File"}${e.isLfs ? " · LFS" : ""}`;
  return `
  <div class="trow ${sel ? "selected" : ""}" data-kind="entry" data-path="${esc(e.path)}">
    <span class="row-check" data-check>${sel ? icon("check", 12) : ""}</span>
    <span class="nm">${fileBadge(e.name, e.type === "dir" ? 22 : 18)}<span class="tname">${esc(e.name)}</span>${e.isLfs ? `<span class="chip chip-lfs">LFS</span>` : ""}</span>
    <span class="muted">${typeLabel}</span>
    <span class="muted">—</span>
    <span class="muted">${e.type === "dir" ? "—" : fmtBytes(e.size)}</span>
    <button class="icon-btn small" data-act="menu" title="More actions">${icon("dots", 18)}</button>
  </div>`;
}

function tableHead(second: string, third = "Modified", fourth = "Size"): string {
  return `<div class="table-head"><span></span><span>Name</span><span>${second}</span><span>${third}</span><span>${fourth}</span><span></span></div>`;
}

function codeResultsHtml(): string {
  if (!state.query.trim() || state.query.trim().length < 3 || !state.codeResults) return "";
  if (state.codeResults.length === 0) return "";
  const rows = state.codeResults
    .slice(0, 12)
    .map(
      (c) => `
      <div class="trow" data-code-repo="${esc(c.repo)}" data-code-path="${esc(c.path)}" style="grid-template-columns:30px minmax(220px,1fr) 200px 42px">
        <span></span>
        <span class="nm">${fileBadge(c.name, 18)}<span class="tname">${esc(c.path)}</span></span>
        <span class="muted">${esc(c.repo)}</span>
        <button class="icon-btn small" data-code-open="${esc(c.htmlUrl)}" title="Open on GitHub">${icon("external", 16)}</button>
      </div>`,
    )
    .join("");
  return `<div class="section-title">Code search results</div>${rows}`;
}

function emptyState(iconName: string, title: string, body: string, actions = ""): string {
  return `
    <div class="empty">
      <div class="e-icon">${icon(iconName, 64)}</div>
      <h3>${esc(title)}</h3>
      <p>${body}</p>
      ${actions}
    </div>`;
}

function renderContent() {
  const content = el("content");
  if (!content) return;
  renderCrumbsViewbar();

  if (state.view === "settings" && !state.currentRepo) {
    renderSettings(content);
    return;
  }

  // Inside a repository
  if (state.currentRepo) {
    if (state.loadingEntries && state.entries.length === 0) {
      content.innerHTML = `<div class="loading-row"><span class="spinner"></span>Loading ${esc(state.currentPath ? (state.currentPath.split("/").pop() ?? state.currentRepo.name) : state.currentRepo.name)}…</div>`;
      return;
    }
    if (state.entriesError) {
      content.innerHTML = emptyState(
        "alert",
        "Could not load this folder",
        esc(state.entriesError),
        `<button class="btn primary" data-act="retry">${icon("refresh", 16)} Try again</button>`,
      );
      wireRetry();
      return;
    }
    const filtered = filterByQuery(sortedEntries(state.entries), (e) => e.name);
    const countEl = el("viewbar-count");
    if (countEl) countEl.textContent = `${state.entries.length} item${state.entries.length === 1 ? "" : "s"}`;
    if (filtered.length === 0) {
      content.innerHTML = state.query.trim()
        ? emptyState("search", "No matches in this folder", `Nothing named “${esc(state.query)}” here. Code search results may appear below.`)
        : emptyState(
            "folderPlus",
            state.currentPath ? "This folder is empty" : "This repository is empty",
            "Upload files or create a folder to get started. Folders in Git are just paths — GitDrive creates a hidden placeholder so empty folders work like Drive folders.",
            `<button class="btn primary" data-act="new-folder">${icon("folderPlus", 16)} New folder</button> <button class="btn" data-act="upload-file">${icon("upload", 16)} Upload</button>`,
          ) + codeResultsHtml();
    } else if (state.viewMode === "grid") {
      content.innerHTML = `<div class="grid">${filtered.map(entryCard).join("")}</div>` + codeResultsHtml();
    } else {
      content.innerHTML = tableHead("Type") + filtered.map(entryRow).join("") + codeResultsHtml();
    }
    wireItemRows(content);
    wireContentActionButtons(content);
    scheduleThumbs();
    return;
  }

  // Repository list views
  if (state.view === "recent") {
    const countEl = el("viewbar-count");
    if (countEl) countEl.textContent = `${state.recent.length} recent`;
    if (state.recent.length === 0) {
      content.innerHTML = emptyState("clock", "Nothing here yet", "Repositories, folders, and files you open will show up here for quick access.", `<button class="btn primary" data-act="go-drive">Browse My Drive</button>`);
      wireContentActionButtons(content);
      return;
    }
    const rows = state.recent
      .map((r, i) => {
        const label = r.type === "repo" ? r.repo : `${r.repo}/${r.path}`;
        return `
        <div class="trow" data-recent="${i}" style="grid-template-columns:30px minmax(220px,1fr) 180px 160px">
          <span></span>
          <span class="nm">${r.type === "repo" ? `<span class="fic fic-repo">${icon("book", 20)}</span>` : fileBadge(r.name, 18)}<span class="tname">${esc(r.type === "repo" ? r.repo : r.name)}</span></span>
          <span class="muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(label)}</span>
          <span class="muted">${new Date(r.ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</span>
        </div>`;
      })
      .join("");
    content.innerHTML = `<div class="table-head" style="grid-template-columns:30px minmax(220px,1fr) 180px 160px"><span></span><span>Name</span><span>Location</span><span>Opened</span></div>` + rows;
    wireRecentRows(content);
    return;
  }

  const isStarred = state.view === "starred";
  const loading = isStarred ? !state.starredLoaded : state.loadingRepos;
  const error = isStarred ? state.starredError : state.reposError;
  const source = isStarred ? state.starred : state.repos;

  if (loading && source.length === 0) {
    content.innerHTML = `<div class="grid">${`<div class="skel"></div>`.repeat(8)}</div>`;
    return;
  }
  if (error && source.length === 0) {
    content.innerHTML = emptyState("alert", "Could not load repositories", esc(error), `<button class="btn primary" data-act="retry">${icon("refresh", 16)} Try again</button>`);
    wireRetry();
    return;
  }
  const filtered = filterByQuery(sortedRepos(source), (r) => `${r.fullName} ${r.description ?? ""}`);
  const countEl = el("viewbar-count");
  if (countEl) countEl.textContent = `${source.length} repositor${source.length === 1 ? "y" : "ies"}`;

  if (filtered.length === 0) {
    content.innerHTML = state.query.trim()
      ? emptyState("search", "No matching repositories", `No repository names match “${esc(state.query)}”.`)
      : isStarred
        ? emptyState("star", "No starred repositories", "Star a repository on GitHub (press ★ on the repo page) and it will show up here.")
        : emptyState(
            "book",
            "No repositories yet",
            "Create your first repository and GitDrive will treat it like a Drive folder — upload files, make folders, and share via GitHub.",
            `<button class="btn primary" data-act="new-repo">${icon("plus", 16)} New repository</button>`,
          );
    wireContentActionButtons(content);
    return;
  }

  content.innerHTML =
    (state.viewMode === "grid"
      ? `<div class="grid">${filtered.map(repoCard).join("")}</div>`
      : tableHead("Owner", "Updated", "Size") + filtered.map(repoRow).join("")) + codeResultsHtml();
  wireItemRows(content);
}

function wireRetry() {
  el("content")?.querySelector('[data-act="retry"]')?.addEventListener("click", () => void refreshCurrent());
}

function wireContentActionButtons(scope: HTMLElement) {
  scope.querySelectorAll<HTMLElement>("[data-act]").forEach((b) => {
    const act = b.dataset.act;
    if (act === "go-drive") b.addEventListener("click", () => goView("drive"));
    if (act === "new-folder") b.addEventListener("click", () => void createFolderFlow());
    if (act === "upload-file") b.addEventListener("click", () => void uploadFilesFlow());
    if (act === "new-repo") b.addEventListener("click", () => createRepoModal());
  });
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

function renderSettings(content: HTMLElement) {
  const u = state.user;
  content.innerHTML = `
    <div class="settings-grid">
      <div class="settings-section">
        <h3>${icon("book", 18)} GitHub account</h3>
        <p class="sec-sub">Signed in as <b>${esc(u?.login ?? "")}</b>${u?.name ? ` (${esc(u.name)})` : ""}. ${u?.publicRepos ?? 0} public repositories.</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn" id="set-profile">${icon("external", 16)} View profile</button>
          <button class="btn danger" id="set-signout">${icon("logout", 16)} Sign out</button>
        </div>
      </div>

      <div class="settings-section">
        <h3>${icon("lock", 18)} Sign in with GitHub (OAuth)</h3>
        <p class="sec-sub">Browser sign-in through GitHub's device flow — no password stored, token kept in the system credential store. Current sign-in method: <b id="set-auth-kind">checking…</b><br>Granted scopes: <span class="mono" id="set-auth-scopes">…</span></p>
        <div class="token-row">
          <input class="input" id="set-oauth-client-id" type="text" placeholder="OAuth App Client ID" autocomplete="off" spellcheck="false" />
          <button class="btn" id="set-oauth-save">${icon("check", 16)} Save Client ID</button>
        </div>
        <div class="small muted" id="set-oauth-source" style="margin-top:8px"></div>
        <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn ghost" id="set-oauth-help">How to create an OAuth App</button>
          <button class="btn ghost" id="set-oauth-clearbuiltin" style="display:none">Use built-in Client ID</button>
          <button class="btn ghost" id="set-oauth-use">Sign out &amp; use browser sign-in…</button>
        </div>
      </div>

      <div class="settings-section desktop-only-setting" id="set-window-section">
        <h3>${icon("layers", 18)} Window &amp; tray</h3>
        <p class="sec-sub">GitDrive can live in the system tray (notification area) instead of quitting. Click the tray icon to show/hide the window; right-click it for Open / Upload files… / Quit.</p>
        <div class="field">
          <label>Minimize button</label>
          <select class="select" id="set-min-behavior">
            <option value="tray" ${getMinBehavior() === "tray" ? "selected" : ""}>Hide to tray</option>
            <option value="minimize" ${getMinBehavior() === "minimize" ? "selected" : ""}>Minimize normally (to taskbar)</option>
          </select>
        </div>
        <div class="field" style="margin-bottom:0">
          <label>Close button</label>
          <select class="select" id="set-close-behavior">
            <option value="ask" ${getCloseBehavior() === "ask" ? "selected" : ""}>Ask every time</option>
            <option value="tray" ${getCloseBehavior() === "tray" ? "selected" : ""}>Hide to tray</option>
            <option value="quit" ${getCloseBehavior() === "quit" ? "selected" : ""}>Quit GitDrive</option>
          </select>
        </div>
      </div>

      <div class="settings-section" id="set-shell-section">
        <h3>${icon("external", 18)} Windows Explorer integration</h3>
        <p class="sec-sub">Adds <b>Upload to GitHub with GitDrive</b> to Explorer right-click menus for files and folders, an <b>Upload files to GitHub…</b> action on folder backgrounds, and the <span class="mono">gitdrive://</span> link handler (e.g. <span class="mono">gitdrive://repo/owner/name/path</span> opens that folder in GitDrive). On Windows 11 these appear under <b>Show more options</b>. Explorer uploads go to your most recently opened repository and folder. Current status: <b id="set-shell-status">checking…</b></p>
        <button class="btn" id="set-shell-toggle">…</button>
      </div>

      <div class="settings-section">
        <h3>${icon("lock", 18)} Access token (alternative)</h3>
        <p class="sec-sub">A token is saved in your system credential store. Replacing it re-validates against GitHub before saving. Classic tokens need the <span class="mono">repo</span> scope.</p>
        <div class="err-box" id="set-token-error" style="display:none"></div>
        <div class="token-row">
          <input class="input" id="set-token-input" type="password" placeholder="ghp_… or github_pat_…" autocomplete="off" spellcheck="false" />
          <button class="btn primary" id="set-token-save">${icon("check", 16)} Save &amp; test</button>
        </div>
        <div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn ghost" id="set-token-toggle">Show token as I type</button>
          <button class="btn ghost" id="set-token-help">Token help</button>
        </div>
      </div>

      <div class="settings-section">
        <h3>${icon("layers", 18)} How files work here</h3>
        <ul class="scope-list">
          <li>${icon("check", 16)}<span>Each <b>repository is a folder</b> and each nested path is a subfolder. There is no separate “Drive” server — GitHub is the storage.</span></li>
          <li>${icon("check", 16)}<span>Files up to <b>25 MB</b> use the GitHub Contents API. Larger files automatically use <b>Git LFS</b>: GitDrive uploads the real object via the LFS API and stores a small pointer file in Git.</span></li>
          <li>${icon("check", 16)}<span>For LFS to resolve everywhere, GitDrive keeps a <span class="mono">.gitattributes</span> file with <span class="mono">* filter=lfs diff=lfs merge=lfs -text</span> in the repository root.</span></li>
          <li>${icon("check", 16)}<span>Folders are virtual paths. Empty folders are kept with a hidden <span class="mono">.gitkeep</span> file, which GitDrive hides from listings.</span></li>
          <li>${icon("alert", 16)}<span>Every upload, rename, and delete is a <b>real Git commit</b> on the selected branch. Renaming a folder makes one commit per file.</span></li>
        </ul>
      </div>

      <div class="settings-section">
        <h3>${icon("clock", 18)} Local data</h3>
        <p class="sec-sub">Recent items, view mode, and sort order are stored only on this computer (browser local storage for this app). Diagnostics (request timings/statuses only — never tokens or file contents) are appended to <span class="mono">%LOCALAPPDATA%\\GitDrive\\gitdrive.log</span>.</p>
        <button class="btn" id="set-clear-recent">${icon("trash", 16)} Clear recent history</button>
      </div>
    </div>`;

  if (isAndroid) {
    el("set-window-section")?.remove();
    el("set-shell-section")?.remove();
  }
  el("set-profile")?.addEventListener("click", () => {
    if (u) void openUrl(u.htmlUrl);
  });
  el("set-signout")?.addEventListener("click", () => void signOut());
  void api
    .tokenKind()
    .then((kind) => {
      const labels: Record<string, string> = {
        oauth: "GitHub OAuth (browser sign-in)",
        "personal-access-token": "Personal access token (classic)",
        "fine-grained": "Fine-grained personal access token",
        unknown: "—",
      };
      const elx = el("set-auth-kind");
      if (elx) elx.textContent = labels[kind] ?? kind;
    })
    .catch(() => {});
  void api
    .authScopes()
    .then((s) => {
      const elx = el("set-auth-scopes");
      if (elx) elx.textContent = s || "— (fine-grained tokens don't report scopes)";
    })
    .catch(() => {});
  const refreshOauthSource = async () => {
    try {
      const src = await api.oauthClientIdSource();
      const labels: Record<string, string> = {
        custom: "Using your saved Client ID.",
        "custom-builtin":
          "Using your saved Client ID (a built-in one is also available — distributed builds give new users one-click sign-in).",
        builtin: "Using the Client ID built into this app — browser sign-in is one click, no setup.",
        none: "No Client ID saved or built in yet — you'll be prompted to connect an OAuth App the first time you use browser sign-in.",
      };
      const labelEl = el("set-oauth-source");
      if (labelEl) labelEl.textContent = labels[src] ?? "";
      const clearBtn = el("set-oauth-clearbuiltin") as HTMLButtonElement | null;
      if (clearBtn) clearBtn.style.display = src === "custom-builtin" ? "inline-flex" : "none";
      const input = el("set-oauth-client-id") as HTMLInputElement | null;
      if (input) input.value = (await api.getOauthClientId()) ?? "";
    } catch {
      /* best effort */
    }
  };
  void refreshOauthSource();
  el("set-oauth-clearbuiltin")?.addEventListener("click", async () => {
    try {
      await api.clearOauthClientId();
      toast("Now using the built-in Client ID.", "success");
      await refreshOauthSource();
    } catch (e) {
      toast(errText(e), "error");
    }
  });
  const refreshShellStatus = async () => {
    try {
      const on = await api.shellIntegrationStatus();
      const st = el("set-shell-status");
      if (st) st.textContent = on ? "on" : "off";
      const btn = el("set-shell-toggle");
      if (btn) btn.textContent = on ? "Remove Explorer integration" : "Add Explorer integration";
    } catch {
      const st = el("set-shell-status");
      if (st) st.textContent = "unavailable";
    }
  };
  void refreshShellStatus();
  el("set-shell-toggle")?.addEventListener("click", async () => {
    const btn = el("set-shell-toggle") as HTMLButtonElement | null;
    if (btn) btn.disabled = true;
    try {
      const on = await api.shellIntegrationStatus();
      if (on) {
        await api.shellIntegrationDisable();
        toast("Explorer integration removed.", "success");
      } else {
        await api.shellIntegrationEnable();
        toast("Explorer integration added — right-click a file or folder in Explorer (under “Show more options” on Windows 11).", "success");
      }
    } catch (e) {
      toast(errText(e), "error");
    } finally {
      if (btn) btn.disabled = false;
      await refreshShellStatus();
    }
  });
  el("set-min-behavior")?.addEventListener("change", (e) => {
    saveJson("gitdrive:min-behavior", (e.target as HTMLSelectElement).value);
    toast("Minimize-button behavior saved.", "success");
  });
  el("set-close-behavior")?.addEventListener("change", (e) => {
    saveJson("gitdrive:close-behavior", (e.target as HTMLSelectElement).value);
    toast("Close-button behavior saved.", "success");
  });
  el("set-oauth-save")?.addEventListener("click", async () => {
    const input = el("set-oauth-client-id") as HTMLInputElement | null;
    const value = (input?.value ?? "").trim();
    if (!value) {
      toast("Paste your OAuth App Client ID first.", "error");
      return;
    }
    try {
      await api.setOauthClientId(value);
      toast("OAuth Client ID saved. It will be used the next time you sign in with GitHub.", "success");
      await refreshOauthSource();
    } catch (e) {
      toast(errText(e), "error");
    }
  });
  el("set-oauth-help")?.addEventListener("click", () => {
    const modal = openModal(`
      <div class="modal-head"><h2>Create a GitHub OAuth App</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
      <div class="modal-body">
        <p class="body-text">GitDrive uses GitHub's device flow, which only needs a Client ID from an OAuth App registered to your account. No client secret is used or stored.</p>
        ${oauthHelpSteps()}
      </div>
      <div class="modal-foot">
        <button class="btn ghost" data-x>Close</button>
        <button class="btn primary" id="oauth-help-open">${icon("external", 16)} Open GitHub OAuth Apps</button>
      </div>`);
    modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", closeModal));
    modal.querySelector("#oauth-help-open")?.addEventListener("click", () => {
      void openUrl("https://github.com/settings/developers");
    });
  });
  el("set-oauth-use")?.addEventListener("click", async () => {
    const ok = await confirmDialog({
      title: "Use browser sign-in instead?",
      body: "This signs you out (removes the current token from this computer) and starts GitHub browser sign-in. Your repositories are untouched.",
      confirmLabel: "Sign out & continue",
    });
    if (!ok) return;
    let cid: string | null = null;
    try {
      cid = await api.getOauthClientId();
    } catch {
      cid = null;
    }
    await api.clearToken();
    state.user = null;
    state.reposLoaded = false;
    state.starredLoaded = false;
    state.previewCache.clear();
    buildLogin();
    void startOAuthFlow(cid);
  });
  el("set-token-help")?.addEventListener("click", tokenHelpModal);
  el("set-token-toggle")?.addEventListener("click", (e) => {
    const input = el("set-token-input") as HTMLInputElement | null;
    if (!input) return;
    input.type = input.type === "password" ? "text" : "password";
    (e.currentTarget as HTMLElement).textContent = input.type === "password" ? "Show token as I type" : "Hide token";
  });
  el("set-token-save")?.addEventListener("click", async () => {
    const input = el("set-token-input") as HTMLInputElement | null;
    const errBox = el("set-token-error");
    const token = input?.value.trim() ?? "";
    if (!token) return;
    const btn = el("set-token-save") as HTMLButtonElement | null;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Testing…";
    }
    try {
      state.user = await api.setToken(token);
      if (input) input.value = "";
      toast(`Signed in as ${state.user.login}`, "success");
      state.reposLoaded = false;
      state.starredLoaded = false;
      buildShell();
      goView("drive");
    } catch (e) {
      if (errBox) {
        errBox.style.display = "block";
        errBox.textContent = errText(e);
      }
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${icon("check", 16)} Save &amp; test`;
      }
    }
  });
  el("set-clear-recent")?.addEventListener("click", async () => {
    const ok = await confirmDialog({ title: "Clear recent history?", body: "This only clears the Recent list on this computer. Nothing on GitHub changes." });
    if (ok) {
      state.recent = [];
      saveJson("gitdrive:recent", []);
      renderSidebar();
      toast("Recent history cleared", "success");
    }
  });
}

// ---------------------------------------------------------------------------
// Preview cache & thumbnails
// ---------------------------------------------------------------------------

function previewKey(path: string): string {
  const r = state.currentRepo;
  return `${r?.owner ?? ""}/${r?.name ?? ""}/${path}@${state.branch ?? r?.defaultBranch ?? "main"}`;
}

async function fetchPreview(entry: Entry): Promise<Preview> {
  const key = previewKey(entry.path);
  const cached = state.previewCache.get(key);
  if (cached) return cached;
  if (!state.currentRepo) throw new Error("No repository open");
  const p = await api.getPreview(state.currentRepo.owner, state.currentRepo.name, entry.path, state.branch);
  state.previewCache.set(key, p);
  return p;
}

function scheduleThumbs() {
  const thumbs = document.querySelectorAll<HTMLElement>("[data-thumb]");
  thumbs.forEach((thumb) => {
    const path = thumb.dataset.thumb ?? "";
    const entry = state.entries.find((e) => e.path === path);
    if (!entry || entry.type !== "file") return;
    void fetchPreview(entry)
      .then((p) => {
        if (p.kind !== "image") return;
        const current = document.querySelector(`[data-thumb="${CSS.escape(path)}"] .thumb-fill-inner`);
        if (current) current.innerHTML = `<img src="${esc(p.data)}" alt="" style="width:100%;height:118px;object-fit:cover;display:block" />`;
      })
      .catch(() => {
        /* leave the type badge */
      });
  });
}

// ---------------------------------------------------------------------------
// Details pane
// ---------------------------------------------------------------------------

function renderDetails() {
  const pane = el("details");
  if (!pane) return;
  const sel = state.details;
  if (!sel) {
    pane.hidden = true;
    pane.innerHTML = "";
    return;
  }
  pane.hidden = false;

  if (sel.kind === "repo") {
    const r = sel.repo;
    pane.innerHTML = `
      <div class="details-head"><b>Details</b><button class="icon-btn small" data-d="close">${icon("x", 17)}</button></div>
      <div class="preview-box"><span class="fic fic-repo" style="color:var(--accent)">${icon("book", 54)}</span></div>
      <div class="detail-name">${esc(r.name)}</div>
      <div class="detail-path">${esc(r.fullName)}</div>
      ${r.description ? `<p class="muted small" style="margin-bottom:10px;line-height:1.5">${esc(r.description)}</p>` : ""}
      <div class="kv"><span class="k">Visibility</span><span class="v">${r.private ? "Private" : "Public"}</span></div>
      <div class="kv"><span class="k">Default branch</span><span class="v mono">${esc(r.defaultBranch)}</span></div>
      <div class="kv"><span class="k">Size</span><span class="v">${fmtBytes(r.sizeKb * 1024)}</span></div>
      <div class="kv"><span class="k">Language</span><span class="v">${esc(r.language ?? "—")}</span></div>
      <div class="kv"><span class="k">Stars / forks</span><span class="v">${r.stargazersCount} / ${r.forksCount}</span></div>
      <div class="kv"><span class="k">Updated</span><span class="v">${fmtDate(r.updatedAt)}</span></div>
      <div class="detail-actions">
        <button class="btn primary" data-d="open">${icon("external", 16)} Open in GitDrive</button>
        <button class="btn" data-d="download">${icon("download", 16)} Download .zip</button>
        <button class="btn" data-d="github">${icon("external", 16)} Open on GitHub</button>
        <button class="btn danger" data-d="delete">${icon("trash", 16)} Delete repository</button>
      </div>`;
    pane.querySelector('[data-d="close"]')?.addEventListener("click", () => {
      state.details = null;
      renderDetails();
    });
    pane.querySelector('[data-d="open"]')?.addEventListener("click", () => openRepo(r));
    pane.querySelector('[data-d="download"]')?.addEventListener("click", () => void downloadRepoArchive(r));
    pane.querySelector('[data-d="github"]')?.addEventListener("click", () => void openUrl(r.htmlUrl));
    pane.querySelector('[data-d="delete"]')?.addEventListener("click", () => void deleteRepoFlow(r));
    return;
  }

  const e = sel.entry;
  const isDir = e.type === "dir";
  pane.innerHTML = `
    <div class="details-head"><b>Details</b><button class="icon-btn small" data-d="close">${icon("x", 17)}</button></div>
    <div class="preview-box" id="detail-preview">
      ${isDir ? `<span class="fic fic-folder">${folderSvg(58)}</span>` : `<span class="loading-row" style="padding:0"><span class="spinner"></span></span>`}
    </div>
    <div class="detail-name">${esc(e.name)}</div>
    <div class="detail-path">${esc(e.path)}</div>
    <div class="kv"><span class="k">Type</span><span class="v">${isDir ? "Folder" : `${extOf(e.name).toUpperCase() || "File"}${e.isLfs ? " · Git LFS" : ""}`}</span></div>
    ${isDir ? "" : `<div class="kv"><span class="k">Size</span><span class="v">${fmtBytes(e.size)}${e.isLfs ? " (stored in LFS)" : ""}</span></div>`}
    <div class="kv"><span class="k">SHA</span><span class="v mono" title="${esc(e.sha)}">${esc(e.sha.slice(0, 12))}…</span></div>
    ${e.isLfs && e.lfsOid ? `<div class="kv"><span class="k">LFS object</span><span class="v mono" title="${esc(e.lfsOid)}">${esc(e.lfsOid.slice(0, 12))}…</span></div>` : ""}
    <div class="detail-actions">
      ${isDir ? `<button class="btn primary" data-d="open">${icon("external", 16)} Open folder</button>` : `<button class="btn primary" data-d="preview">${icon("eye", 16)} Preview</button>`}
      <button class="btn" data-d="download">${icon("download", 16)} ${isDir ? "Download .zip" : "Download"}</button>
      <button class="btn" data-d="rename">${icon("edit", 16)} Rename</button>
      ${e.htmlUrl ? `<button class="btn" data-d="github">${icon("external", 16)} Open on GitHub</button>` : ""}
      <button class="btn danger" data-d="delete">${icon("trash", 16)} Delete</button>
    </div>`;
  pane.querySelector('[data-d="close"]')?.addEventListener("click", () => {
    state.details = null;
    renderDetails();
  });
  pane.querySelector('[data-d="open"]')?.addEventListener("click", () => openEntry(e));
  pane.querySelector('[data-d="preview"]')?.addEventListener("click", () => void openPreviewModal(e));
  pane.querySelector('[data-d="download"]')?.addEventListener("click", () => void downloadEntry(e));
  pane.querySelector('[data-d="rename"]')?.addEventListener("click", () => void renameEntryFlow(e));
  pane.querySelector('[data-d="github"]')?.addEventListener("click", () => {
    if (e.htmlUrl) void openUrl(e.htmlUrl);
  });
  pane.querySelector('[data-d="delete"]')?.addEventListener("click", () => void deleteEntryFlow(e));

  if (!isDir) {
    void fetchPreview(e)
      .then((p) => {
        if (!state.details || state.details.kind !== "entry" || state.details.entry.path !== e.path) return;
        const box = el("detail-preview");
        if (!box) return;
        if (p.kind === "image") box.innerHTML = `<img src="${esc(p.data)}" alt="" />`;
        else if (p.kind === "text") box.innerHTML = `<pre>${esc(p.data.slice(0, 6000))}</pre>`;
        else box.innerHTML = `<div class="preview-empty">${fileBadge(e.name, 34)}<div style="margin-top:10px">${esc(p.message ?? "No preview available.")}</div></div>`;
      })
      .catch(() => {
        const box = el("detail-preview");
        if (box) box.innerHTML = `<div class="preview-empty">Preview failed to load.<br/>Download the file to view it.</div>`;
      });
  }
}

// ---------------------------------------------------------------------------
// Item interaction (click / dblclick / context menu / kebab)
// ---------------------------------------------------------------------------

function findRepo(full: string): Repo | undefined {
  return (
    state.repos.find((r) => r.fullName === full) ??
    state.starred.find((r) => r.fullName === full) ??
    (state.currentRepo?.fullName === full ? state.currentRepo : undefined)
  );
}

function findEntry(path: string): Entry | undefined {
  return state.entries.find((e) => e.path === path);
}

function selectOnly(key: string, sel: DetailsSel) {
  state.selected = new Set([key]);
  state.details = sel;
  renderCrumbsViewbar();
  renderContent();
  // renderContent() above re-renders crumbs too; scoping is fine.
  renderDetails();
}

function toggleSelect(key: string) {
  if (state.selected.has(key)) state.selected.delete(key);
  else state.selected.add(key);
  renderCrumbsViewbar();
  renderContent();
}

function wireItemRows(content: HTMLElement) {
  content.querySelectorAll<HTMLElement>("[data-kind]").forEach((node) => {
    node.addEventListener("click", (ev) => {
      const target = ev.target as HTMLElement;
      const isRepo = node.dataset.kind === "repo";
      const key = isRepo ? (node.dataset.full ?? "") : (node.dataset.path ?? "");
      if (target.closest("[data-check]")) {
        toggleSelect(key);
        return;
      }
      if (target.closest('[data-act="menu"]')) return;
      const obj = isRepo ? findRepo(key) : findEntry(key);
      if (!obj) return;
      if (ev.ctrlKey || ev.metaKey) {
        toggleSelect(key);
        return;
      }
      selectOnly(key, isRepo ? { kind: "repo", repo: obj as Repo } : { kind: "entry", entry: obj as Entry });
    });
    node.addEventListener("dblclick", (ev) => {
      if ((ev.target as HTMLElement).closest('[data-act="menu"]')) return;
      const isRepo = node.dataset.kind === "repo";
      const key = isRepo ? (node.dataset.full ?? "") : (node.dataset.path ?? "");
      const obj = isRepo ? findRepo(key) : findEntry(key);
      if (!obj) return;
      if (isRepo) openRepo(obj as Repo);
      else void openEntry(obj as Entry);
    });
    node.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      const isRepo = node.dataset.kind === "repo";
      const key = isRepo ? (node.dataset.full ?? "") : (node.dataset.path ?? "");
      const obj = isRepo ? findRepo(key) : findEntry(key);
      if (obj) openItemMenu(ev.clientX, ev.clientY, obj, isRepo ? "repo" : "entry");
    });
  });
  content.querySelectorAll<HTMLElement>("[data-act='menu']").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const node = btn.closest<HTMLElement>("[data-kind]");
      if (!node) return;
      const isRepo = node.dataset.kind === "repo";
      const key = isRepo ? (node.dataset.full ?? "") : (node.dataset.path ?? "");
      const obj = isRepo ? findRepo(key) : findEntry(key);
      if (!obj) return;
      const r = btn.getBoundingClientRect();
      openItemMenu(r.right - 210, r.bottom + 4, obj, isRepo ? "repo" : "entry");
    });
  });
  // Code-search rows
  content.querySelectorAll<HTMLElement>("[data-code-repo]").forEach((row) => {
    row.addEventListener("click", (ev) => {
      if ((ev.target as HTMLElement).closest("[data-code-open]")) return;
      void openCodeResult(row.dataset.codeRepo ?? "", row.dataset.codePath ?? "");
    });
  });
  content.querySelectorAll<HTMLElement>("[data-code-open]").forEach((b) =>
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void openUrl(b.dataset.codeOpen ?? "");
    }),
  );
}

function wireRecentRows(content: HTMLElement) {
  content.querySelectorAll<HTMLElement>("[data-recent]").forEach((row) =>
    row.addEventListener("click", () => {
      const item = state.recent[Number(row.dataset.recent)];
      if (item) void openRecent(item);
    }),
  );
}

function openItemMenu(x: number, y: number, obj: Repo | Entry, kind: "repo" | "entry") {
  if (kind === "repo") {
    const r = obj as Repo;
    showMenu(x, y, [
      { label: "Open", icon: "external" },
      { label: "Download .zip", icon: "download" },
      { label: "Open on GitHub", icon: "external" },
      { label: "Copy GitHub URL", icon: "copy" },
      { sep: true, label: "", icon: "" },
      { label: "Delete repository", icon: "trash", danger: true },
    ], (label) => {
      if (label === "Open") openRepo(r);
      if (label === "Download .zip") void downloadRepoArchive(r);
      if (label === "Open on GitHub") void openUrl(r.htmlUrl);
      if (label === "Copy GitHub URL") void copyText(r.htmlUrl);
      if (label === "Delete repository") void deleteRepoFlow(r);
    });
    return;
  }
  const e = obj as Entry;
  const items: MenuItemDef[] = [
    e.type === "dir" ? { label: "Open", icon: "external" } : { label: "Preview", icon: "eye" },
    { label: e.type === "dir" ? "Download .zip" : "Download", icon: "download" },
    { label: "Rename", icon: "edit" },
    { label: "Copy path", icon: "copy" },
  ];
  if (e.htmlUrl) items.push({ label: "Open on GitHub", icon: "external" });
  items.push({ sep: true, label: "", icon: "" }, { label: "Delete", icon: "trash", danger: true });
  showMenu(x, y, items, (label) => {
    if (label === "Open" || label === "Preview") void openEntry(e);
    if (label === "Download" || label === "Download .zip") void downloadEntry(e);
    if (label === "Rename") void renameEntryFlow(e);
    if (label === "Copy path") void copyText(e.path);
    if (label === "Open on GitHub" && e.htmlUrl) void openUrl(e.htmlUrl);
    if (label === "Delete") void deleteEntryFlow(e);
  });
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied: ${text}`, "success");
  } catch {
    toast(`Copy failed — text is: ${text}`, "error");
  }
}

// ---------------------------------------------------------------------------
// Navigation / loading
// ---------------------------------------------------------------------------

function clearSearch() {
  state.query = "";
  state.codeResults = null;
  const input = el("search-input") as HTMLInputElement | null;
  if (input) input.value = "";
  const clear = el("search-clear");
  if (clear) clear.style.display = "none";
}

function goView(view: View) {
  state.view = view;
  state.currentRepo = null;
  state.currentPath = "";
  state.entries = [];
  state.selected.clear();
  state.details = null;
  clearSearch();
  renderSidebar();
  renderDetails();
  renderContent();
  if (view === "drive") void loadRepos();
  if (view === "starred") void loadStarred();
}

function exitRepo() {
  state.currentRepo = null;
  state.currentPath = "";
  state.entries = [];
  state.selected.clear();
  state.details = null;
  state.view = "drive";
  clearSearch();
  renderSidebar();
  renderDetails();
  renderContent();
  void loadRepos();
}

interface LastContext {
  owner: string;
  repo: string;
  path: string;
  branch: string;
}

function loadLastContext(): LastContext | null {
  return loadJson<LastContext | null>("gitdrive:last-context", null);
}

function saveLastContext() {
  if (!state.currentRepo) return;
  saveJson("gitdrive:last-context", {
    owner: state.currentRepo.owner,
    repo: state.currentRepo.name,
    path: state.currentPath,
    branch: state.branch ?? state.currentRepo.defaultBranch,
  } satisfies LastContext);
}

async function navigateTo(path: string) {
  if (!state.currentRepo) return;
  state.currentPath = path;
  state.selected.clear();
  state.details = null;
  renderDetails();
  saveLastContext();
  await loadEntries();
}

function openRepo(repo: Repo) {
  state.view = "drive";
  state.currentRepo = repo;
  state.currentPath = "";
  state.branch = repo.defaultBranch;
  state.branches = [];
  state.entries = [];
  state.entriesError = null;
  state.selected.clear();
  state.details = null;
  clearSearch();
  saveLastContext();
  pushRecent({ owner: repo.owner, repo: repo.name, path: "", type: "repo", name: repo.name });
  renderSidebar();
  renderDetails();
  renderContent();
  void loadEntries();
  void api
    .listBranches(repo.owner, repo.name)
    .then((bs) => {
      if (state.currentRepo?.fullName === repo.fullName) {
        state.branches = bs;
        renderCrumbsViewbar();
      }
    })
    .catch(() => {
      /* pill still shows the default branch */
    });
}

async function openRecent(item: RecentItem) {
  let repo = state.repos.find((r) => r.fullName === `${item.owner}/${item.repo}`) ?? state.starred.find((r) => r.fullName === `${item.owner}/${item.repo}`);
  if (!repo) {
    try {
      repo = await api.getRepo(item.owner, item.repo);
    } catch (e) {
      toast(errText(e), "error");
      return;
    }
  }
  openRepo(repo);
  if (item.type === "dir") {
    state.currentPath = item.path;
    void loadEntries();
  } else if (item.type === "file") {
    state.currentPath = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
    await loadEntries();
    const entry = state.entries.find((e) => e.path === item.path);
    if (entry && entry.type === "file") {
      state.details = { kind: "entry", entry };
      renderDetails();
      void openPreviewModal(entry);
    } else {
      toast("That file no longer exists (or was moved).", "error");
    }
  }
}

async function openCodeResult(fullRepo: string, path: string) {
  const [owner, repoName] = fullRepo.split("/");
  if (!owner || !repoName) return;
  const item: RecentItem = {
    owner,
    repo: repoName,
    path: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
    type: "file",
    name: baseName(path),
    ts: Date.now(),
  };
  // Path saved for recent should be the file itself; openRecent derives the folder.
  item.path = path;
  await openRecent(item);
}

async function openEntry(e: Entry) {
  if (e.type === "dir") await navigateTo(e.path);
  else {
    state.details = { kind: "entry", entry: e };
    renderDetails();
    renderContent();
    await openPreviewModal(e);
  }
}

async function refreshCurrent() {
  if (state.currentRepo) await loadEntries(true);
  else if (state.view === "starred") await loadStarred(true);
  else await loadRepos(true);
}

async function loadRepos(force = false) {
  if (state.reposLoaded && !force) return;
  state.loadingRepos = true;
  state.reposError = null;
  try {
    renderContent();
    state.repos = await withTimeout(api.listRepos(), 70_000, "Loading repositories");
    state.reposLoaded = true;
  } catch (e) {
    console.error("[GitDrive] listRepos failed:", e);
    state.reposError = errText(e);
    toast(errText(e), "error");
  } finally {
    state.loadingRepos = false;
    renderSidebar();
    if (!state.currentRepo) renderContent();
  }
}

async function loadStarred(force = false) {
  if (state.starredLoaded && !force && state.view === "starred") {
    renderContent();
    return;
  }
  state.starredError = null;
  try {
    renderContent();
    state.starred = await withTimeout(api.listStarred(), 70_000, "Loading starred repositories");
    state.starredLoaded = true;
  } catch (e) {
    state.starredError = errText(e);
    toast(errText(e), "error");
  } finally {
    renderSidebar();
    if (!state.currentRepo && state.view === "starred") renderContent();
  }
}

async function loadEntries(force = false) {
  const repo = state.currentRepo;
  if (!repo) return;
  void force;
  const seq = ++entriesSeq;
  state.loadingEntries = true;
  state.entriesError = null;
  try {
    if (state.entries.length === 0) renderContent();
    const entries = await withTimeout(
      api.listDir(repo.owner, repo.name, state.currentPath, state.branch),
      120_000,
      "Loading folder",
    );
    if (seq !== entriesSeq || state.currentRepo?.fullName !== repo.fullName) return;
    state.entries = entries;
  } catch (e) {
    if (seq !== entriesSeq) return;
    state.entriesError = errText(e);
    toast(errText(e), "error");
  } finally {
    if (seq === entriesSeq) {
      state.loadingEntries = false;
      if (state.currentRepo) renderContent();
    }
  }
}

async function runCodeSearch() {
  const q = state.query.trim();
  if (q.length < 3) {
    state.codeResults = null;
    renderContent();
    return;
  }
  const seq = ++codeSeq;
  try {
    const results = await api.searchCode(q);
    if (seq === codeSeq) {
      state.codeResults = results;
      renderContent();
    }
  } catch {
    if (seq === codeSeq) {
      state.codeResults = [];
      renderContent();
    }
  }
}

// ---------------------------------------------------------------------------
// Preview modal
// ---------------------------------------------------------------------------

async function openPreviewModal(e: Entry) {
  if (!state.currentRepo) return;
  pushRecent({ owner: state.currentRepo.owner, repo: state.currentRepo.name, path: e.path, type: e.type, name: e.name });
  renderSidebar();
  const modal = openModal(
    `
    <div class="modal-head"><h2 style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.name)}</h2>
      <button class="icon-btn" data-x>${icon("x", 18)}</button></div>
    <div class="modal-body">
      <div class="preview-box" id="pm-preview" style="min-height:220px">
        <span class="meta" style="display:flex;gap:10px;align-items:center;color:var(--text-2)"><span class="spinner"></span>Loading preview${e.isLfs ? " from Git LFS" : ""}…</span>
      </div>
      <div class="kv"><span class="k">Path</span><span class="v mono" style="font-size:12px">${esc(e.path)}</span></div>
      <div class="kv"><span class="k">Size</span><span class="v">${fmtBytes(e.size)}${e.isLfs ? " (LFS)" : ""}</span></div>
    </div>
    <div class="modal-foot" style="justify-content:space-between">
      <span style="display:flex;gap:8px">
        <button class="btn ghost" id="pm-download">${icon("download", 16)} Download</button>
        <button class="btn ghost" id="pm-rename">${icon("edit", 16)} Rename</button>
        <button class="btn ghost" id="pm-delete" style="color:var(--red)">${icon("trash", 16)} Delete</button>
      </span>
      <button class="btn primary" data-x>Done</button>
    </div>`,
    true,
  );
  modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", closeModal));
  modal.querySelector("#pm-download")?.addEventListener("click", () => void downloadEntry(e));
  modal.querySelector("#pm-rename")?.addEventListener("click", () => {
    closeModal();
    void renameEntryFlow(e);
  });
  modal.querySelector("#pm-delete")?.addEventListener("click", () => {
    closeModal();
    void deleteEntryFlow(e);
  });

  try {
    const p = await fetchPreview(e);
    const box = modal.querySelector<HTMLElement>("#pm-preview");
    if (!box) return;
    if (p.kind === "image") {
      box.innerHTML = `<img src="${esc(p.data)}" alt="${esc(e.name)}" style="max-height:58vh;width:auto;max-width:100%" />`;
    } else if (p.kind === "text") {
      box.innerHTML = `<pre style="max-height:58vh">${esc(p.data)}</pre>`;
    } else {
      box.innerHTML = `<div class="preview-empty">${fileBadge(e.name, 40)}<div style="margin-top:12px;font-size:15px;font-weight:600;color:var(--text)">${esc(e.name)}</div><div style="margin-top:6px">${esc(p.message ?? "No preview available for this file type.")}</div></div>`;
    }
  } catch (err) {
    const box = modal.querySelector<HTMLElement>("#pm-preview");
    if (box) box.innerHTML = `<div class="preview-empty">${esc(errText(err))}</div>`;
  }
}

// ---------------------------------------------------------------------------
// Launch actions (Explorer context menu uploads, gitdrive:// links)
// ---------------------------------------------------------------------------

function promptRepoPicker(): Promise<Repo | null> {
  return new Promise((resolve) => {
    const modal = openModal(`
      <div class="modal-head"><h2>Upload to which repository?</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
      <div class="modal-body">
        <p class="body-text">You launched this upload from Explorer before opening a repository in GitDrive. Pick where it should go — GitDrive will remember it as your last-used repository for next time.</p>
        <div class="field">
          <input class="input" id="rp-filter" placeholder="Filter repositories…" autocomplete="off" spellcheck="false" />
        </div>
        <div id="rp-list" style="max-height:300px;overflow-y:auto;display:flex;flex-direction:column;gap:2px"></div>
      </div>
      <div class="modal-foot"><button class="btn ghost" data-x>Cancel</button></div>`);
    const done = (v: Repo | null) => {
      resolve(v);
      closeModal();
    };
    modalDismiss = () => done(null);
    const renderList = (q: string) => {
      const list = modal.querySelector<HTMLElement>("#rp-list");
      if (!list) return;
      const needle = q.trim().toLowerCase();
      const items = sortedRepos(state.repos).filter(
        (r) => !needle || r.fullName.toLowerCase().includes(needle),
      );
      list.innerHTML = items.length
        ? items
            .map(
              (r) =>
                `<button class="menu-item" data-full="${esc(r.fullName)}">${icon(r.private ? "lock" : "book", 16)}<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.name)}</span><span class="muted small" style="margin-left:auto">${esc(r.owner)}</span></button>`,
            )
            .join("")
        : `<p class="muted small" style="padding:8px 2px">No repositories match.</p>`;
      list.querySelectorAll<HTMLElement>("[data-full]").forEach((b) =>
        b.addEventListener("click", () => {
          const repo = state.repos.find((r) => r.fullName === b.dataset.full);
          if (repo) done(repo);
        }),
      );
    };
    const filter = modal.querySelector<HTMLInputElement>("#rp-filter");
    filter?.addEventListener("input", () => renderList(filter.value));
    modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => done(null)));
    renderList("");
    filter?.focus();
  });
}

async function handleLaunchPayloads(items: LaunchPayload[]) {
  for (const item of items) {
    try {
      if (item.kind === "open-url" && item.owner && item.repo) {
        await loadRepos();
        let repo =
          state.repos.find((r) => r.owner === item.owner && r.name === item.repo) ??
          state.starred.find((r) => r.owner === item.owner && r.name === item.repo);
        if (!repo) {
          try {
            repo = await api.getRepo(item.owner, item.repo);
          } catch (e) {
            toast(errText(e), "error");
            continue;
          }
        }
        openRepo(repo);
        if (item.path) await navigateTo(item.path);
        continue;
      }

      if (item.kind !== "upload" && item.kind !== "upload-here") continue;
      await loadRepos();
      const ctx = loadLastContext();
      let repo = ctx
        ? state.repos.find((r) => r.owner === ctx.owner && r.name === ctx.repo)
        : undefined;
      if (!repo && ctx) {
        try {
          repo = await api.getRepo(ctx.owner, ctx.repo);
        } catch {
          repo = undefined;
        }
      }
      if (!repo) {
        repo = (await promptRepoPicker()) ?? undefined;
      }
      if (!repo) {
        toast("Upload canceled — no repository selected.", "error");
        continue;
      }
      const matchesCtx = !!ctx && ctx.owner === repo.owner && ctx.repo === repo.name;
      openRepo(repo);
      if (matchesCtx && ctx.branch && ctx.branch !== repo.defaultBranch) {
        state.branch = ctx.branch;
      }
      if (matchesCtx && ctx.path) {
        await navigateTo(ctx.path);
      } else {
        await loadEntries();
      }

      if (item.kind === "upload-here") {
        const picked = (await openDialog({
          multiple: true,
          directory: false,
          title: "Upload files to GitHub",
          ...(item.dir ? { defaultPath: item.dir } : {}),
        })) as string[] | string | null;
        if (!picked) continue;
        await uploadLocalPaths(Array.isArray(picked) ? picked : [picked]);
      } else if (item.paths.length) {
        await uploadLocalPaths(item.paths);
      }
    } catch (e) {
      console.error("[GitDrive] launch action failed:", e);
      toast(errText(e), "error");
    }
  }
}

let launchBusy = false;
let launchQueued = false;

async function drainPendingLaunches() {
  if (!state.user || !el("sidebar")) return;
  if (launchBusy) {
    launchQueued = true;
    return;
  }
  launchBusy = true;
  try {
    let items = await api.takePendingLaunches();
    while (items.length) {
      await handleLaunchPayloads(items);
      items = await api.takePendingLaunches();
    }
  } catch (e) {
    console.error("[GitDrive] draining launches failed:", e);
  } finally {
    launchBusy = false;
    if (launchQueued) {
      launchQueued = false;
      void drainPendingLaunches();
    }
  }
}

// ---------------------------------------------------------------------------
// CRUD flows
// ---------------------------------------------------------------------------

function requireRepo(): Repo | null {
  if (!state.currentRepo) {
    toast("Open a repository first — repositories are the folders in GitDrive. Use “New repository” or click one in My Drive.", "error");
    return null;
  }
  return state.currentRepo;
}

async function createFolderFlow() {
  const repo = requireRepo();
  if (!repo) return;
  const name = await promptDialog({
    title: "New folder",
    label: "Folder name or path",
    hint: "Nested paths like photos/2026 are fine. Folders are stored in Git with a hidden .gitkeep marker.",
    confirmLabel: "Create folder",
  });
  if (name === null || !name.trim()) return;
  const clean = name.trim().replace(/^\/+|\/+$/g, "");
  if (clean.split("/").some((s) => !s.trim() || s === "." || s === "..")) {
    toast("Invalid folder path.", "error");
    return;
  }
  const dest = state.currentPath ? `${state.currentPath}/${clean}` : clean;
  try {
    await api.createFolder(repo.owner, repo.name, state.branch, dest);
    toast(`Folder “${clean}” created`, "success");
    await loadEntries(true);
  } catch (e) {
    toast(errText(e), "error");
  }
}

async function uploadFilesFlow() {
  const repo = requireRepo();
  if (!repo) return;
  const picked = (await openDialog({ multiple: true, directory: false, title: "Upload files to GitHub" })) as string[] | string | null;
  if (!picked) return;
  const paths = Array.isArray(picked) ? picked : [picked];
  await uploadLocalPaths(paths);
}

async function uploadLocalPaths(paths: string[]) {
  const repo = requireRepo();
  if (!repo || paths.length === 0) return;
  const existing = new Set(state.entries.map((e) => e.name));
  const conflicts = paths.map(baseName).filter((n) => existing.has(n));
  if (conflicts.length > 0) {
    const ok = await confirmDialog({
      title: "Replace existing files?",
      body: `These names already exist in this folder: ${conflicts.join(", ")}. Uploading will update them (each upload is a new Git commit).`,
      confirmLabel: "Replace & upload",
      warn: "The previous versions stay in Git history and can be restored on GitHub.",
    });
    if (!ok) return;
  }
  let anyFail = false;
  for (const src of paths) {
    const info = await api.inspectLocalPath(src).catch(() => null);
    const id = newTransferId();
    const destDir = state.currentPath;
    try {
      if (info?.isDir) {
        const folderName = baseName(src);
        const dest = destDir ? `${destDir}/${folderName}` : folderName;
        const summary = await api.uploadFolder(repo.owner, repo.name, state.branch, dest, src, id);
        toast(`Uploaded folder “${folderName}” (${summary.uploaded} files)`, "success");
      } else {
        const dest = destDir ? `${destDir}/${baseName(src)}` : baseName(src);
        await api.uploadFile(repo.owner, repo.name, state.branch, dest, src, id);
        toast(`Uploaded ${baseName(src)}`, "success");
      }
    } catch (e) {
      anyFail = true;
      transfers.set(id, {
        id, label: baseName(src), file: errText(e), done: 0, total: 0, percent: 0, phase: "failed", status: "failed",
      });
      renderTransfers();
      toast(errText(e), "error");
    }
  }
  void anyFail;
  await loadEntries(true);
}

async function uploadFolderPrompt() {
  if (isAndroid) {
    toast("Folder upload isn't available on Android yet — use File upload and pick your files.", "error");
    return;
  }
  const repo = requireRepo();
  if (!repo) return;
  const picked = (await openDialog({ multiple: false, directory: true, title: "Upload folder to GitHub" })) as string | string[] | null;
  if (!picked) return;
  const src = Array.isArray(picked) ? picked[0] : picked;
  const ok = await confirmDialog({
    title: `Upload “${baseName(src)}”?`,
    body: "Every file in the folder (except any .git folder) will be uploaded as its own commit. Files ≥ 25 MB go through Git LFS. Existing files with the same path will be updated.",
    confirmLabel: "Upload folder",
  });
  if (!ok) return;
  await uploadLocalPaths([src]);
}

async function renameEntryFlow(e: Entry) {
  const repo = requireRepo();
  if (!repo) return;
  const name = await promptDialog({
    title: e.type === "dir" ? "Rename folder" : "Rename file",
    label: "New name",
    initial: e.name,
    hint: e.type === "dir" ? "Renaming a folder rewrites every file inside it (one commit per file)." : "Renaming keeps a copy of the old version in Git history.",
    confirmLabel: "Rename",
  });
  if (name === null || !name.trim() || name.trim() === e.name) return;
  const clean = name.trim();
  if (clean.includes("/") || clean.includes("\\")) {
    toast("The new name cannot contain slashes. Rename from inside its parent folder instead.", "error");
    return;
  }
  const parent = e.path.includes("/") ? e.path.slice(0, e.path.lastIndexOf("/")) : "";
  const dest = parent ? `${parent}/${clean}` : clean;
  const id = newTransferId();
  try {
    await api.renamePath(repo.owner, repo.name, state.branch, e.path, dest, e.type, id);
    toast(`Renamed to “${clean}”`, "success");
    state.previewCache.clear();
    state.details = null;
    state.selected.clear();
    renderDetails();
    await loadEntries(true);
  } catch (err) {
    const t = transfers.get(id);
    if (t) t.status = "failed";
    renderTransfers();
    toast(errText(err), "error");
  }
}

async function deleteEntryFlow(e: Entry) {
  const repo = requireRepo();
  if (!repo) return;
  const ok = await confirmDialog({
    title: `Delete “${e.name}”?`,
    body:
      e.type === "dir"
        ? "This permanently deletes the folder and every file inside it from this branch. Each deletion is a Git commit, so the content remains recoverable from Git history on GitHub."
        : "This permanently deletes the file from this branch. The deletion is a Git commit, so the file remains recoverable from Git history on GitHub.",
    confirmLabel: "Delete",
    danger: true,
  });
  if (!ok) return;
  try {
    await api.deletePath(repo.owner, repo.name, state.branch, e.path, e.type);
    toast(`Deleted “${e.name}”`, "success");
    state.previewCache.delete(previewKey(e.path));
    state.details = null;
    state.selected.delete(e.path);
    renderDetails();
    await loadEntries(true);
  } catch (err) {
    toast(errText(err), "error");
  }
}

async function deleteSelected() {
  const repo = requireRepo();
  if (!repo || state.selected.size === 0) return;
  const items = [...state.selected]
    .map((p) => findEntry(p))
    .filter((e): e is Entry => !!e);
  const ok = await confirmDialog({
    title: `Delete ${items.length} selected item${items.length === 1 ? "" : "s"}?`,
    body: items.map((e) => e.name).join(", "),
    confirmLabel: "Delete",
    danger: true,
    warn: "Deletions are Git commits — files remain recoverable from repository history.",
  });
  if (!ok) return;
  for (const e of items) {
    try {
      await api.deletePath(repo.owner, repo.name, state.branch, e.path, e.type);
    } catch (err) {
      toast(errText(err), "error");
    }
  }
  state.selected.clear();
  state.details = null;
  renderDetails();
  await loadEntries(true);
}

async function downloadSelected() {
  const repo = requireRepo();
  if (!repo) return;
  const items = [...state.selected]
    .map((p) => findEntry(p))
    .filter((e): e is Entry => !!e);
  for (const e of items) await downloadEntry(e);
}

async function downloadEntry(e: Entry) {
  const repo = requireRepo();
  if (!repo) return;
  const isZip = e.type === "dir";
  const dest = (await saveDialog({
    defaultPath: isZip ? `${e.name}.zip` : e.name,
    title: isZip ? "Download folder as ZIP" : "Download file",
    ...(isZip ? { filters: [{ name: "ZIP archive", extensions: ["zip"] }] } : {}),
  })) as string | null;
  if (!dest) return;
  const id = newTransferId();
  try {
    if (isZip) {
      await api.downloadFolderZip(repo.owner, repo.name, e.path, state.branch, dest, id);
    } else {
      await api.downloadFile(repo.owner, repo.name, e.path, state.branch, dest, id);
    }
    toast(`Downloaded to ${dest}`, "success");
  } catch (err) {
    transfers.set(id, {
      id, label: e.name, file: errText(err), done: 0, total: 0, percent: 0, phase: "failed", status: "failed",
    });
    renderTransfers();
    toast(errText(err), "error");
  }
}

async function downloadRepoArchive(r: Repo) {
  const branch = state.currentRepo?.fullName === r.fullName ? (state.branch ?? r.defaultBranch) : r.defaultBranch;
  const dest = (await saveDialog({
    defaultPath: `${r.name}-${branch.replaceAll("/", "-")}.zip`,
    title: "Download repository archive",
    filters: [{ name: "ZIP archive", extensions: ["zip"] }],
  })) as string | null;
  if (!dest) return;
  const id = newTransferId();
  try {
    await api.downloadRepoArchive(r.owner, r.name, branch, dest, id);
    toast(`Downloaded to ${dest}`, "success");
  } catch (err) {
    transfers.set(id, {
      id, label: `${r.fullName}.zip`, file: errText(err), done: 0, total: 0, percent: 0, phase: "failed", status: "failed",
    });
    renderTransfers();
    toast(errText(err), "error");
  }
}

function createRepoModal() {
  const modal = openModal(`
    <div class="modal-head"><h2>New repository</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
    <form id="repo-form">
      <div class="modal-body">
        <div class="err-box" id="repo-error" style="display:none"></div>
        <div class="field">
          <label>Repository name *</label>
          <input class="input" id="repo-name" placeholder="my-drive-files" autocomplete="off" spellcheck="false" />
          <div class="hint">Letters, numbers, dots, hyphens, and underscores. This becomes a top-level folder in GitDrive.</div>
        </div>
        <div class="field">
          <label>Description</label>
          <input class="input" id="repo-desc" placeholder="Optional short description" autocomplete="off" />
        </div>
        <div class="switch-row" id="repo-private-row">
          <div class="sw-text"><b>Private</b><span>Only you (and collaborators) can see this repository.</span></div>
          <span class="switch on" id="repo-private-sw"></span>
        </div>
        <div class="switch-row" id="repo-init-row">
          <div class="sw-text"><b>Initialize with a README</b><span>Creates the default branch so files can be uploaded right away. Recommended.</span></div>
          <span class="switch on" id="repo-init-sw"></span>
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn ghost" data-x>Cancel</button>
        <button type="submit" class="btn primary" id="repo-submit">${icon("plus", 16)} Create repository</button>
      </div>
    </form>`);
  let priv = true;
  let init = true;
  const bindSwitch = (rowId: string, swId: string, get: () => boolean, set: (v: boolean) => void) => {
    modal.querySelector(`#${rowId}`)?.addEventListener("click", () => {
      set(!get());
      modal.querySelector(`#${swId}`)?.classList.toggle("on", get());
    });
  };
  bindSwitch("repo-private-row", "repo-private-sw", () => priv, (v) => (priv = v));
  bindSwitch("repo-init-row", "repo-init-sw", () => init, (v) => (init = v));
  modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", closeModal));
  modal.querySelector<HTMLInputElement>("#repo-name")?.focus();
  modal.querySelector("#repo-form")?.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const name = (modal.querySelector<HTMLInputElement>("#repo-name")?.value ?? "").trim();
    const desc = (modal.querySelector<HTMLInputElement>("#repo-desc")?.value ?? "").trim();
    const errBox = modal.querySelector<HTMLElement>("#repo-error");
    const btn = modal.querySelector<HTMLButtonElement>("#repo-submit");
    if (!name) {
      if (errBox) {
        errBox.style.display = "block";
        errBox.textContent = "Enter a repository name.";
      }
      return;
    }
    if (btn) btn.disabled = true;
    try {
      const repo = await api.createRepo(name, desc || null, priv, init);
      closeModal();
      state.reposLoaded = false;
      toast(`Repository ${repo.fullName} created`, "success");
      openRepo(repo);
      void loadRepos(true);
    } catch (e) {
      if (errBox) {
        errBox.style.display = "block";
        errBox.textContent = errText(e);
      }
      if (btn) btn.disabled = false;
    }
  });
}

async function deleteRepoFlow(r: Repo) {
  const typed = await promptDialog({
    title: "Delete repository?",
    label: `Type ${r.name} to confirm`,
    hint: "This deletes the entire repository on GitHub, including all files and history. This is the one action GitDrive cannot undo — use GitHub's confirmation for protected repos if shown.",
    confirmLabel: "Delete repository",
  });
  if (typed === null) return;
  if (typed.trim() !== r.name) {
    toast(`Name did not match “${r.name}” — repository kept.`, "error");
    return;
  }
  try {
    await api.deleteRepo(r.owner, r.name);
    toast(`Deleted ${r.fullName}`, "success");
    state.reposLoaded = false;
    if (state.currentRepo?.fullName === r.fullName) exitRepo();
    else {
      void loadRepos(true);
      renderContent();
    }
  } catch (e) {
    toast(errText(e), "error");
  }
}

// ---------------------------------------------------------------------------
// Content events (delegation for rows is bound per-render in wireItemRows)
// ---------------------------------------------------------------------------

function attachContentEvents() {
  // Keyboard niceties on the content area.
  el("content-wrap")?.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
    if (typing) return;
    if (e.key === "Delete" && state.selected.size > 0 && state.currentRepo) void deleteSelected();
    if (e.key === "Enter") {
      const node = target.closest<HTMLElement>("[data-kind]");
      if (node) {
        const isRepo = node.dataset.kind === "repo";
        const key = isRepo ? (node.dataset.full ?? "") : (node.dataset.path ?? "");
        const obj = isRepo ? findRepo(key) : findEntry(key);
        if (obj) {
          if (isRepo) openRepo(obj as Repo);
          else void openEntry(obj as Entry);
        }
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Drag & drop
// ---------------------------------------------------------------------------

function setDropOverlay(show: boolean, paths?: string[]) {
  let overlay = document.getElementById("drop-overlay");
  if (!show) {
    overlay?.remove();
    return;
  }
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = "drop-overlay";
    overlay.className = "drop-overlay";
    document.body.appendChild(overlay);
  }
  const n = paths?.length ?? 0;
  overlay.innerHTML = `<div class="drop-box">Drop to upload to GitHub${n > 1 ? ` (${n} items)` : ""}<span>${state.currentRepo ? `Into ${state.currentPath ? `${esc(state.currentRepo.name)}/${esc(state.currentPath)}` : esc(state.currentRepo.name)} on branch ${esc(state.branch ?? state.currentRepo.defaultBranch)}` : "Open a repository first"}</span></div>`;
}

async function setupDragDrop() {
  try {
    const win = getCurrentWindow();
    await win.onDragDropEvent((event) => {
      const payload = event.payload as unknown as { type: string; paths?: string[] };
      if (payload.type === "enter" || payload.type === "over") {
        setDropOverlay(true, payload.paths);
      } else if (payload.type === "leave") {
        setDropOverlay(false);
      } else if (payload.type === "drop") {
        setDropOverlay(false);
        const paths = payload.paths ?? [];
        if (!state.currentRepo) {
          toast("Drop files inside a repository — open a repo (or create one) first.", "error");
          return;
        }
        void uploadLocalPaths(paths);
      }
    });
  } catch {
    /* drag-drop unavailable in this environment */
  }
}

// ---------------------------------------------------------------------------
// OAuth device-flow sign-in (browser)
// ---------------------------------------------------------------------------

function oauthHelpSteps(): string {
  return `
    <ol class="oauth-steps">
      <li>On GitHub, open <b>Settings → Developer settings → OAuth Apps</b>.</li>
      <li>Click <b>New OAuth App</b>. Name: <code>GitDrive</code>. Homepage URL: <code>http://localhost</code>. Authorization callback URL: <code>http://localhost</code> (GitDrive's device flow doesn't use it, but GitHub requires a value).</li>
      <li>Register it and copy the <b>Client ID</b> — that's all GitDrive needs. No client secret is used or stored.</li>
    </ol>`;
}

function promptClientIdModal(): Promise<string | null> {
  return new Promise((resolve) => {
    const modal = openModal(`
      <div class="modal-head"><h2>Connect a GitHub OAuth App</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
      <form id="cid-form">
        <div class="modal-body">
          <p class="body-text">GitDrive signs you in through GitHub's browser device flow, which needs a Client ID from an OAuth App registered to your GitHub account (free, takes a minute, no secret involved):</p>
          ${oauthHelpSteps()}
          <div class="err-box" id="cid-error" style="display:none"></div>
          <div class="field">
            <label>OAuth App Client ID</label>
            <input class="input mono" id="cid-input" placeholder="e.g. Iv1.a1b2c3d4e5f6a7b8" autocomplete="off" spellcheck="false" />
            <div class="hint">Stored only on this computer. Anyone installing GitDrive later can reuse this same Client ID in Settings.</div>
          </div>
        </div>
        <div class="modal-foot">
          <button type="button" class="btn ghost" id="cid-open-dev">Open GitHub OAuth Apps</button>
          <span style="flex:1"></span>
          <button type="button" class="btn" data-x>Cancel</button>
          <button type="submit" class="btn primary">Save &amp; continue</button>
        </div>
      </form>`);
    const done = (v: string | null) => {
      resolve(v);
      closeModal();
    };
    modalDismiss = () => done(null);
    const input = modal.querySelector<HTMLInputElement>("#cid-input");
    input?.focus();
    modal.querySelector("#cid-open-dev")?.addEventListener("click", () => {
      void openUrl("https://github.com/settings/developers");
    });
    modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", () => done(null)));
    modal.querySelector("#cid-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      const value = (input?.value ?? "").trim();
      const errBox = modal.querySelector<HTMLElement>("#cid-error");
      if (!value) {
        if (errBox) {
          errBox.style.display = "block";
          errBox.textContent = "Paste the Client ID from your OAuth App first.";
        }
        return;
      }
      void (async () => {
        try {
          await api.setOauthClientId(value);
          done(value);
        } catch (err) {
          if (errBox) {
            errBox.style.display = "block";
            errBox.textContent = errText(err);
          }
        }
      })();
    });
  });
}

async function startOAuthFlow(forcedClientId?: string | null) {
  let cancelled = false;
  let clientId: string | null = forcedClientId ?? null;
  if (!clientId) {
    try {
      clientId = await api.getOauthClientId();
    } catch {
      clientId = null;
    }
  }
  if (!clientId) {
    clientId = await promptClientIdModal();
    if (!clientId) return;
  }
  const cid: string = clientId;

  const modal = openModal(`
    <div class="modal-head"><h2>Sign in with GitHub</h2><button class="icon-btn" data-x>${icon("x", 18)}</button></div>
    <div class="modal-body">
      <div id="oauth-body"><div class="loading-row"><span class="spinner"></span>Contacting GitHub…</div></div>
    </div>
    <div class="modal-foot"><button class="btn ghost" id="oauth-cancel">Cancel</button></div>`);
  const body = modal.querySelector<HTMLElement>("#oauth-body");
  const done = () => {
    cancelled = true;
    closeModal();
  };
  modalDismiss = () => {
    cancelled = true;
  };
  modal.querySelectorAll("[data-x]").forEach((b) => b.addEventListener("click", done));
  modal.querySelector("#oauth-cancel")?.addEventListener("click", done);
  const setBody = (html: string) => {
    if (body) body.innerHTML = html;
  };
  const fail = (msg: string) => {
    setBody(`
      <div class="err-box">${esc(msg)}</div>
      <p class="body-text">You can try again, or close this dialog and use the personal-access-token form instead.</p>`);
    const foot = modal.querySelector(".modal-foot");
    if (foot) {
      foot.innerHTML = `<button class="btn ghost" id="oauth-close2">Close</button><button class="btn primary" id="oauth-retry">${icon("refresh", 16)} Try again</button>`;
      foot.querySelector("#oauth-retry")?.addEventListener("click", () => {
        modalDismiss = null;
        closeModal();
        void startOAuthFlow(cid);
      });
      foot.querySelector("#oauth-close2")?.addEventListener("click", done);
    }
  };

  let start: DeviceStart;
  try {
    start = await api.oauthDeviceStart(cid);
  } catch (e) {
    if (!cancelled) fail(errText(e));
    return;
  }
  if (cancelled) return;

  const verifyUrl = start.verificationUri || "https://github.com/login/device";
  setBody(`
    <p class="body-text">Enter this code on GitHub to authorize GitDrive:</p>
    <div class="device-code">${esc(start.userCode)}</div>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px">
      <button class="btn primary" id="oauth-open">${icon("external", 16)} Open github.com/login/device</button>
      <button class="btn" id="oauth-copy">${icon("copy", 16)} Copy code</button>
    </div>
    <div class="waiting-row"><span class="spinner"></span><span>Waiting for GitHub authorization… (code expires in about ${Math.max(1, Math.round(start.expiresIn / 60))} min)</span></div>
    <p class="small muted" style="margin-top:12px;line-height:1.55">Requested access: repositories — read/write files, including Git LFS. You can revoke GitDrive any time under GitHub Settings → Applications. Your password is only ever entered on github.com.</p>`);
  modal.querySelector("#oauth-open")?.addEventListener("click", () => {
    void openUrl(verifyUrl);
  });
  modal.querySelector("#oauth-copy")?.addEventListener("click", () => {
    void copyText(start.userCode);
  });
  void openUrl(verifyUrl).catch(() => {
    /* the button above can open it manually */
  });

  let interval = Math.max(start.interval || 5, 5);
  const deadline = Date.now() + start.expiresIn * 1000;
  let errors = 0;
  while (!cancelled && Date.now() < deadline) {
    const waitUntil = Date.now() + (interval + 2) * 1000;
    while (!cancelled && Date.now() < waitUntil && Date.now() < deadline) {
      await new Promise((r) => window.setTimeout(r, 250));
    }
    if (cancelled) return;

    let poll: DevicePoll;
    try {
      poll = await api.oauthDevicePoll(cid, start.deviceCode);
      errors = 0;
    } catch (e) {
      errors += 1;
      if (errors >= 3) {
        fail(errText(e));
        return;
      }
      continue;
    }

    if (poll.status === "success" && poll.accessToken) {
      modalDismiss = null;
      try {
        state.user = await api.setToken(poll.accessToken);
      } catch (e) {
        fail(`GitHub authorized GitDrive, but validating the token failed: ${errText(e)}`);
        return;
      }
      closeModal();
      toast(`Signed in as ${state.user.login}`, "success");
      state.reposLoaded = false;
      buildShell();
      void loadRepos().then(() => drainPendingLaunches());
      void setupDragDrop();
      return;
    }
    if (poll.status === "slow_down") {
      interval += 5;
      continue;
    }
    if (poll.status === "authorization_pending") continue;
    fail(poll.errorDescription || `GitHub sign-in ended (${poll.status}).`);
    return;
  }
  if (!cancelled) {
    fail("This sign-in code expired before GitHub was authorized. Try again to get a new code.");
  }
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

function buildLogin(error?: string) {
  const app = el("app");
  if (!app) return;
  app.innerHTML = `
    ${titlebarHtml()}
    <div class="login-wrap">
      <div class="login-card">
        <div class="login-logo">${driveLogo(56)}</div>
        <h1>Git<span class="accent">Drive</span></h1>
        <p class="login-sub">Use your GitHub repositories like Google Drive —<br/>browse, upload, preview, and download your files.</p>
        ${error ? `<div class="login-error">${esc(error)}</div>` : ""}
        <button class="btn btn-oauth" id="login-oauth" type="button">${githubMark(20)} Continue with GitHub</button>
        <p class="small muted" style="margin:10px 0 0;line-height:1.5">Opens github.com in your browser to sign in — GitDrive never sees your password.</p>
        <div class="login-divider">or paste a token</div>
        <form id="login-form">
          <div class="field">
            <label style="text-align:left">GitHub personal access token</label>
            <input class="input" id="login-token" type="password" placeholder="ghp_… or github_pat_…" autocomplete="off" spellcheck="false" />
          </div>
          <button class="btn primary wide" id="login-submit" type="submit">${icon("check", 17)} Connect GitHub</button>
        </form>
        <div class="login-note">
          <b>Your token never leaves this PC.</b> GitDrive stores it in the system credential store and sends it only to api.github.com over HTTPS.
          Classic tokens need the <code>repo</code> scope. Files ≥ 25 MB are uploaded with Git LFS.
        </div>
        <ol class="login-steps">
          <li>Open <b>Settings → Developer settings → Personal access tokens</b> on GitHub.</li>
          <li>Create a classic token with the <b>repo</b> scope (plus <b>delete_repo</b> if you want to delete repositories from GitDrive), with an expiry you like.</li>
          <li>Paste it here and press <b>Connect GitHub</b>.</li>
        </ol>
        <button class="btn ghost" id="login-open-token">${icon("external", 15)} Create a token on GitHub</button>
      </div>
    </div>`;

  el("login-open-token")?.addEventListener("click", () => {
    void openUrl("https://github.com/settings/tokens/new?description=GitDrive&scopes=repo,read:user");
  });
  el("login-oauth")?.addEventListener("click", () => {
    void startOAuthFlow();
  });
  el("login-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = el("login-token") as HTMLInputElement | null;
    const btn = el("login-submit") as HTMLButtonElement | null;
    const token = input?.value.trim() ?? "";
    if (!token) {
      buildLogin("Paste a token first.");
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Connecting…";
    }
    try {
      state.user = await api.setToken(token);
      buildShell();
      void loadRepos().then(() => drainPendingLaunches());
      void setupDragDrop();
    } catch (err) {
      buildLogin(errText(err));
    }
  });
  el("login-token")?.focus();
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

function setupGlobalChrome() {
  initWindowControls();
  const toasts = document.createElement("div");
  toasts.id = "toasts-root";
  toasts.className = "toasts";
  document.body.appendChild(toasts);

  const transfersRoot = document.createElement("div");
  transfersRoot.id = "transfers-root";
  document.body.appendChild(transfersRoot);

  const menuRoot = document.createElement("div");
  menuRoot.id = "menu-root";
  document.body.appendChild(menuRoot);

  const modalRoot = document.createElement("div");
  modalRoot.id = "modal-root";
  document.body.appendChild(modalRoot);

  document.addEventListener("pointerdown", (e) => {
    const menu = document.querySelector("#menu-root .menu");
    if (menu && !menu.contains(e.target as Node)) closeMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeMenu();
      closeModal();
    }
    if (e.key === "/" && el("search-input")) {
      const target = e.target as HTMLElement;
      if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA") {
        e.preventDefault();
        el("search-input")?.focus();
      }
    }
  });
  window.addEventListener("resize", closeMenu);

  void onTransferProgress((p) => upsertTransfer(p));
  void onLaunchAction(() => void drainPendingLaunches());
}

async function init() {
  setupGlobalChrome();
  let has = false;
  try {
    has = await api.hasToken();
  } catch {
    has = false;
  }
  if (!has) {
    buildLogin();
    return;
  }
  try {
    state.user = await api.getUser();
    buildShell();
    void loadRepos().then(() => drainPendingLaunches());
    void setupDragDrop();
  } catch (e) {
    buildLogin(`Saved token no longer works: ${errText(e)} Paste a fresh token to continue.`);
  }
}

void init();

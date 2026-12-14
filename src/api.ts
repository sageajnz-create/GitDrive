import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface UserInfo {
  login: string;
  name: string | null;
  avatarUrl: string;
  htmlUrl: string;
  publicRepos: number | null;
}

export interface Repo {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  description: string | null;
  private: boolean;
  htmlUrl: string;
  defaultBranch: string;
  sizeKb: number;
  stargazersCount: number;
  forksCount: number;
  updatedAt: string | null;
  language: string | null;
  archived: boolean;
}

export interface Entry {
  name: string;
  path: string;
  type: "file" | "dir";
  sha: string;
  size: number;
  htmlUrl: string | null;
  downloadUrl: string | null;
  isLfs: boolean;
  lfsOid: string | null;
}

export interface Preview {
  kind: "image" | "text" | "binary";
  mime: string;
  data: string;
  size: number;
  isLfs: boolean;
  message: string | null;
}

export interface SearchItem {
  name: string;
  path: string;
  htmlUrl: string;
  repo: string;
}

export interface DeviceStart {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export interface DevicePoll {
  status: string; // success | authorization_pending | slow_down | access_denied | expired_token | ...
  accessToken: string | null;
  errorDescription: string | null;
}

export interface LaunchPayload {
  kind: "upload" | "upload-here" | "open-url" | string;
  paths: string[];
  dir: string | null;
  owner: string | null;
  repo: string | null;
  path: string | null;
}

export interface UploadSummary {
  uploaded: number;
  bytes: number;
}

export interface TransferProgress {
  id: string;
  label: string;
  file: string;
  done: number;
  total: number;
  percent: number;
  phase: string;
}

export const api = {
  hasToken: () => invoke<boolean>("auth_has_token"),
  clearToken: () => invoke<void>("auth_clear_token"),
  setToken: (token: string) => invoke<UserInfo>("auth_set_token", { token }),
  getUser: () => invoke<UserInfo>("auth_get_user"),
  tokenKind: () => invoke<string>("auth_token_kind"),
  authScopes: () => invoke<string>("auth_scopes"),

  getOauthClientId: () => invoke<string | null>("get_oauth_client_id"),
  oauthClientIdSource: () => invoke<string>("get_oauth_client_id_source"),
  clearOauthClientId: () => invoke<void>("clear_oauth_client_id"),
  setOauthClientId: (clientId: string) => invoke<void>("set_oauth_client_id", { clientId }),
  oauthDeviceStart: (clientId: string) =>
    invoke<DeviceStart>("oauth_device_start", { clientId }),
  oauthDevicePoll: (clientId: string, deviceCode: string) =>
    invoke<DevicePoll>("oauth_device_poll", { clientId, deviceCode }),

  listRepos: () => invoke<Repo[]>("list_repos"),
  listStarred: () => invoke<Repo[]>("list_starred_repos"),
  getRepo: (owner: string, repo: string) => invoke<Repo>("get_repo", { owner, repo }),
  createRepo: (name: string, description: string | null, priv: boolean, autoInit: boolean) =>
    invoke<Repo>("create_repo", { name, description, private: priv, autoInit }),
  deleteRepo: (owner: string, repo: string) => invoke<void>("delete_repo", { owner, repo }),
  listBranches: (owner: string, repo: string) =>
    invoke<string[]>("list_branches", { owner, repo }),

  listDir: (owner: string, repo: string, path: string, refName: string | null) =>
    invoke<Entry[]>("list_dir", { owner, repo, path, refName }),
  getPreview: (owner: string, repo: string, path: string, refName: string | null) =>
    invoke<Preview>("get_preview", { owner, repo, path, refName }),

  inspectLocalPath: (path: string) =>
    invoke<{ isDir: boolean; size: number }>("inspect_local_path", { path }),

  uploadFile: (
    owner: string, repo: string, refName: string | null,
    destPath: string, srcPath: string, transferId: string,
  ) =>
    invoke<number>("upload_local_file", {
      owner, repo, refName, destPath, srcPath, transferId,
    }),
  uploadFolder: (
    owner: string, repo: string, refName: string | null,
    destDir: string, srcDir: string, transferId: string,
  ) =>
    invoke<UploadSummary>("upload_folder", {
      owner, repo, refName, destDir, srcDir, transferId,
    }),
  createFolder: (owner: string, repo: string, refName: string | null, path: string) =>
    invoke<void>("create_folder", { owner, repo, path, refName }),

  renamePath: (
    owner: string, repo: string, refName: string | null,
    oldPath: string, newPath: string, entryType: string, transferId: string,
  ) =>
    invoke<void>("rename_path", {
      owner, repo, refName, oldPath, newPath, entryType, transferId,
    }),
  deletePath: (owner: string, repo: string, refName: string | null, path: string, entryType: string) =>
    invoke<void>("delete_path", { owner, repo, path, entryType, refName }),

  downloadFile: (
    owner: string, repo: string, path: string, refName: string | null,
    destPath: string, transferId: string,
  ) =>
    invoke<void>("download_file", { owner, repo, path, refName, destPath, transferId }),
  downloadFolderZip: (
    owner: string, repo: string, path: string, refName: string | null,
    destPath: string, transferId: string,
  ) =>
    invoke<void>("download_folder_zip", { owner, repo, path, refName, destPath, transferId }),
  downloadRepoArchive: (
    owner: string, repo: string, refName: string | null,
    destPath: string, transferId: string,
  ) =>
    invoke<void>("download_repo_archive", { owner, repo, refName, destPath, transferId }),

  searchCode: (query: string) => invoke<SearchItem[]>("search_code", { query }),

  quitApp: () => invoke<void>("quit_app"),
  takePendingLaunches: () => invoke<LaunchPayload[]>("take_pending_launches"),
  shellIntegrationStatus: () => invoke<boolean>("shell_integration_status"),
  shellIntegrationEnable: () => invoke<void>("shell_integration_enable"),
  shellIntegrationDisable: () => invoke<void>("shell_integration_disable"),
};

export function onCloseRequested(cb: () => void): Promise<UnlistenFn> {
  return listen("close-requested", () => cb());
}

export function onLaunchAction(cb: () => void): Promise<UnlistenFn> {
  return listen("launch-action", () => cb());
}

export function onTransferProgress(
  cb: (p: TransferProgress) => void,
): Promise<UnlistenFn> {
  return listen<TransferProgress>("transfer-progress", (e) => cb(e.payload));
}

let counter = 0;
export function newTransferId(): string {
  counter += 1;
  return `t${Date.now()}-${counter}`;
}

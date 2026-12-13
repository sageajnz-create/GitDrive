mod github;
mod storage;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            github::auth_has_token,
            github::auth_clear_token,
            github::auth_set_token,
            github::auth_get_user,
            github::auth_token_kind,
            github::get_oauth_client_id,
            github::get_oauth_client_id_source,
            github::clear_oauth_client_id,
            github::set_oauth_client_id,
            github::oauth_device_start,
            github::oauth_device_poll,
            github::list_repos,
            github::list_starred_repos,
            github::get_repo,
            github::create_repo,
            github::delete_repo,
            github::list_branches,
            github::list_dir,
            github::get_preview,
            github::inspect_local_path,
            github::upload_local_file,
            github::upload_folder,
            github::create_folder,
            github::rename_path,
            github::delete_path,
            github::download_file,
            github::download_folder_zip,
            github::download_repo_archive,
            github::search_code,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GitDrive");
}

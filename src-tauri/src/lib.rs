mod github;
mod storage;

use tauri::{Emitter, Manager};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Initial launch (Explorer context menu / gitdrive:// protocol) args.
    if let Some(p) = github::payload_from_args(&std::env::args().collect::<Vec<_>>()) {
        github::enqueue_launch(p);
    }

    let mut builder = tauri::Builder::default();

    // Single-instance + focus/forward launching is a desktop-only concern;
    // mobile OSes already deliver one activity per app.
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            let args: Vec<String> = argv.into_iter().skip(1).collect();
            if let Some(p) = github::payload_from_args(&args) {
                github::enqueue_launch(p);
                let _ = app.emit("launch-action", ());
            }
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            if let Ok(dir) = app.path().app_data_dir() {
                storage::init_data_dir(dir);
            }
            Ok(())
        })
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
            github::take_pending_launches,
            github::shell_integration_status,
            github::shell_integration_enable,
            github::shell_integration_disable,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GitDrive");
}

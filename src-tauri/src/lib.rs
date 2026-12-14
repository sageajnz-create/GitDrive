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
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            if let Ok(dir) = app.path().app_data_dir() {
                storage::init_data_dir(dir);
            }
            #[cfg(desktop)]
            {
                use tauri::image::Image;
                use tauri::menu::MenuBuilder;
                use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

                fn show_main(app: &tauri::AppHandle) {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.show();
                        let _ = w.unminimize();
                        let _ = w.set_focus();
                    }
                }

                let handle = app.handle().clone();
                match Image::from_bytes(include_bytes!("../icons/icon.png")) {
                    Ok(icon) => {
                        let menu = MenuBuilder::new(&handle)
                            .text("open", "Open GitDrive")
                            .text("upload", "Upload files…")
                            .separator()
                            .text("quit", "Quit GitDrive")
                            .build();
                        match menu {
                            Ok(menu) => {
                                let built = TrayIconBuilder::new()
                                    .icon(icon)
                                    .menu(&menu)
                                    .tooltip("GitDrive")
                                    .on_menu_event(|app, event| match event.id().as_ref() {
                                        "open" => show_main(app),
                                        "upload" => {
                                            show_main(app);
                                            github::enqueue_launch(github::LaunchPayload {
                                                kind: "upload-here".into(),
                                                paths: Vec::new(),
                                                dir: None,
                                                owner: None,
                                                repo: None,
                                                path: None,
                                            });
                                            let _ = app.emit("launch-action", ());
                                        }
                                        "quit" => {
                                            github::QUITTING.store(true, std::sync::atomic::Ordering::SeqCst);
                                            app.exit(0);
                                        }
                                        _ => {}
                                    })
                                    .on_tray_icon_event(|tray, event| {
                                        if let TrayIconEvent::Click {
                                            button: MouseButton::Left,
                                            button_state: MouseButtonState::Up,
                                            ..
                                        } = event
                                        {
                                            let app = tray.app_handle();
                                            if let Some(w) = app.get_webview_window("main") {
                                                if w.is_visible().unwrap_or(false) {
                                                    let _ = w.hide();
                                                } else {
                                                    let _ = w.show();
                                                    let _ = w.set_focus();
                                                }
                                            }
                                        }
                                    })
                                    .build(&handle);
                                if let Err(e) = built {
                                    github::log_line(&format!("tray icon failed: {e}"));
                                }
                            }
                            Err(e) => github::log_line(&format!("tray menu failed: {e}")),
                        }
                    }
                    Err(e) => github::log_line(&format!("tray icon image failed: {e}")),
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if !github::QUITTING.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                    let _ = window.emit("close-requested", ());
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            github::auth_has_token,
            github::auth_clear_token,
            github::auth_set_token,
            github::auth_get_user,
            github::auth_token_kind,
            github::auth_scopes,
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
            github::quit_app,
            github::take_pending_launches,
            github::shell_integration_status,
            github::shell_integration_enable,
            github::shell_integration_disable,
        ])
        .run(tauri::generate_context!())
        .expect("error while running GitDrive");
}

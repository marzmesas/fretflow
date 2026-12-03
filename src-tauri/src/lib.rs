mod audio_io;
mod commands;
mod input_event;
mod ipc;
mod meter_mock;
mod midi;
mod session;
mod subscription;

use commands::{
    get_app_info, get_input_connection_status, start_mock_audio_meter, stop_mock_audio_meter,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // DSN is baked in at build time; without one Sentry stays off. Guard must live for the whole app run.
    let _sentry = option_env!("SENTRY_DSN")
        .filter(|d| !d.is_empty())
        .map(|dsn| {
            sentry::init((
                dsn,
                sentry::ClientOptions {
                    release: sentry::release_name!(),
                    send_default_pii: false,
                    ..Default::default()
                },
            ))
        });
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            get_app_info,
            get_input_connection_status,
            start_mock_audio_meter,
            stop_mock_audio_meter,
            audio_io::list_audio_input_devices,
            audio_io::get_default_audio_input_device,
            audio_io::get_audio_preferences,
            audio_io::set_audio_preferences,
            audio_io::start_input_monitor,
            audio_io::stop_input_monitor,
            audio_io::get_input_device_stream_info,
            midi::list_midi_input_ports,
            midi::start_midi_input_listen,
            midi::stop_midi_input_listen,
            session::get_session,
            session::dev_sign_in,
            session::request_sign_in_code,
            session::verify_sign_in_code,
            session::get_auth_token,
            session::sign_out,
            subscription::get_subscription_state,
            subscription::sync_subscription_now,
            subscription::set_subscription_api_base,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

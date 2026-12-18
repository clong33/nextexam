use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    time::Duration,
};
use tauri::Manager;

#[derive(Serialize, Deserialize)]
struct Draft {
    deadline: f64,
    answers: String,
}

fn draft_path(app: &tauri::AppHandle, identity: &str) -> Result<PathBuf, String> {
    let folder = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
    Ok(folder.join(format!(
        "{}.draft",
        hex::encode(Sha256::digest(identity.as_bytes()))
    )))
}

#[cfg(windows)]
mod dpapi {
    use std::{ffi::c_void, ptr};

    #[repr(C)]
    struct Blob {
        size: u32,
        data: *mut u8,
    }

    #[link(name = "Crypt32")]
    extern "system" {
        fn CryptProtectData(
            input: *const Blob,
            description: *const u16,
            entropy: *const Blob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
        fn CryptUnprotectData(
            input: *const Blob,
            description: *mut *mut u16,
            entropy: *const Blob,
            reserved: *const c_void,
            prompt: *const c_void,
            flags: u32,
            output: *mut Blob,
        ) -> i32;
    }
    #[link(name = "Kernel32")]
    extern "system" {
        fn LocalFree(ptr: *mut c_void) -> *mut c_void;
    }

    pub fn crypt(input: &[u8], decrypt: bool) -> Result<Vec<u8>, String> {
        let source = Blob {
            size: input.len() as u32,
            data: input.as_ptr() as *mut u8,
        };
        let mut output = Blob {
            size: 0,
            data: ptr::null_mut(),
        };
        let ok = unsafe {
            if decrypt {
                CryptUnprotectData(
                    &source,
                    ptr::null_mut(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    1,
                    &mut output,
                )
            } else {
                CryptProtectData(
                    &source,
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    ptr::null(),
                    1,
                    &mut output,
                )
            }
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let bytes =
            unsafe { std::slice::from_raw_parts(output.data, output.size as usize).to_vec() };
        unsafe {
            LocalFree(output.data.cast());
        }
        Ok(bytes)
    }
}

#[cfg(not(windows))]
mod dpapi {
    pub fn crypt(_: &[u8], _: bool) -> Result<Vec<u8>, String> {
        Err("Encrypted drafts currently require Windows.".into())
    }
}

#[tauri::command]
async fn api_call(
    url: String,
    token: String,
    action: String,
    data: Value,
) -> Result<Value, String> {
    let parsed = reqwest::Url::parse(url.trim_end_matches('/')).map_err(|e| e.to_string())?;
    let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (parsed.scheme() != "https" && !(local && parsed.scheme() == "http"))
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.path() != "/"
    {
        return Err("Enter an HTTPS service address (HTTP only on localhost).".into());
    }
    const ACTIONS: &[&str] = &[
        "login", "logout", "account", "students", "upload", "list", "start", "pdf", "submit",
        "review", "download",
    ];
    if !ACTIONS.contains(&action.as_str()) {
        return Err("Unknown action.".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| e.to_string())?;
    let mut request = client.post(format!("{}{}", parsed, action)).json(&data);
    if !token.is_empty() {
        request = request.bearer_auth(token);
    }
    let response = request
        .send()
        .await
        .map_err(|e| format!("Cannot reach service: {e}"))?;
    let status = response.status();
    let body: Value = response.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(body["error"]
            .as_str()
            .unwrap_or("Service rejected request.")
            .into());
    }
    Ok(body)
}

#[tauri::command]
fn save_draft(
    app: tauri::AppHandle,
    identity: String,
    deadline: f64,
    answers: String,
) -> Result<(), String> {
    if !deadline.is_finite() || answers.len() > 4 * 1024 * 1024 {
        return Err("Invalid draft.".into());
    }
    let path = draft_path(&app, &identity)?;
    let raw = serde_json::to_vec(&Draft { deadline, answers }).map_err(|e| e.to_string())?;
    let encrypted = dpapi::crypt(&raw, false)?;
    let tmp = path.with_extension("tmp");
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| e.to_string())?;
    file.write_all(&encrypted).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn load_draft(app: tauri::AppHandle, identity: String) -> Result<Option<Draft>, String> {
    let path = draft_path(&app, &identity)?;
    if !path.exists() {
        return Ok(None);
    }
    let decrypted = dpapi::crypt(&fs::read(path).map_err(|e| e.to_string())?, true)?;
    serde_json::from_slice(&decrypted)
        .map(Some)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn remove_draft(app: tauri::AppHandle, identity: String) -> Result<(), String> {
    let path = draft_path(&app, &identity)?;
    if path.exists() {
        fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn write_export(path: String, answers: String) -> Result<(), String> {
    fs::write(path, answers).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            api_call,
            save_draft,
            load_draft,
            remove_draft,
            write_export
        ])
        .run(tauri::generate_context!())
        .expect("NextExam could not start");
}

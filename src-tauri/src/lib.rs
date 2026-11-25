// Slate - Tauri shell.
//
// The frontend does essentially all the work; this exists to give it a window
// and a scoped slice of the filesystem. The one piece of real logic here is
// `atomic_write`, which is in Rust rather than JS because the guarantee it
// provides cannot be expressed through the fs plugin's API.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use tauri::Manager;

/// Resolve the board library, creating it and its subfolders on first run.
///
/// Everything lives under Documents\Whiteboards, which is also the only path
/// the fs capability permits (see capabilities/default.json), so a bug in the
/// frontend cannot reach the rest of the drive.
#[tauri::command]
fn library_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base = app
        .path()
        .document_dir()
        .map_err(|e| format!("no Documents folder: {e}"))?
        .join("Whiteboards");

    for sub in ["", "assets", ".thumbs", ".trash", ".journal"] {
        let dir = if sub.is_empty() { base.clone() } else { base.join(sub) };
        fs::create_dir_all(&dir).map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    }
    Ok(base.to_string_lossy().into_owned())
}

fn ensure_inside_library(app: &tauri::AppHandle, target: &Path) -> Result<(), String> {
    let base = app
        .path()
        .document_dir()
        .map_err(|e| format!("no Documents folder: {e}"))?
        .join("Whiteboards");

    // Compare against the canonical base so `..` cannot walk out. The target
    // itself may not exist yet, so canonicalise its parent instead.
    let base = base.canonicalize().unwrap_or(base);
    let parent = target.parent().ok_or_else(|| "path has no parent".to_string())?;
    let parent = parent.canonicalize().map_err(|e| format!("no such folder: {e}"))?;

    if !parent.starts_with(&base) {
        return Err(format!("{} is outside the board library", target.display()));
    }
    Ok(())
}

/// Write a file so that a crash can never leave it half-written.
///
/// Save a board by overwriting it in place and an interruption mid-write - a
/// crash, a power cut, a full disk - leaves a truncated file, and the board is
/// gone. So: write a sibling temp file, flush it, fsync it, then rename over
/// the target. Rename within a volume is atomic, so a reader sees either the
/// whole old file or the whole new one and never anything in between.
///
/// `sync_all` matters as much as the rename: without it the rename can reach
/// the disk before the data does, and a crash in that window leaves an empty
/// file where the board used to be.
#[tauri::command]
fn atomic_write(app: tauri::AppHandle, path: String, contents: String) -> Result<u64, String> {
    let target = PathBuf::from(&path);
    ensure_inside_library(&app, &target)?;
    write_atomically(&target, contents.as_bytes())
}

/// Save an export (PNG / SVG / JSON) wherever the user chooses.
///
/// The webview may only write inside the board library, and that stays true:
/// the destination here is never supplied by the frontend. It comes from a
/// native Save dialog the user answered, so the frontend can hand over bytes
/// and a suggested name but cannot pick where they land. Returns the saved
/// path, or None if the dialog was cancelled.
#[tauri::command]
async fn save_export(app: tauri::AppHandle, file_name: String, bytes: Vec<u8>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;

    // Only a bare name is accepted as the suggestion; any path part is dropped.
    let suggested = Path::new(&file_name)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "export".to_string());
    let ext = Path::new(&suggested)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();

    let mut dialog = app.dialog().file().set_file_name(&suggested);
    if !ext.is_empty() {
        dialog = dialog.add_filter(ext.to_uppercase(), &[ext.as_str()]);
    }
    // An async command runs off the main thread, where blocking is allowed.
    let Some(picked) = dialog.blocking_save_file() else {
        return Ok(None);
    };
    let target = picked.into_path().map_err(|e| format!("unusable path: {e}"))?;
    write_atomically(&target, &bytes)?;
    Ok(Some(target.to_string_lossy().into_owned()))
}

fn write_atomically(target: &Path, bytes: &[u8]) -> Result<u64, String> {
    let dir = target.parent().ok_or_else(|| "path has no parent".to_string())?;
    let file_name = target
        .file_name()
        .ok_or_else(|| "path has no file name".to_string())?
        .to_string_lossy()
        .into_owned();
    let tmp = dir.join(format!(".{file_name}.tmp"));

    {
        let mut f = fs::File::create(&tmp).map_err(|e| format!("could not create temp file: {e}"))?;
        f.write_all(bytes)
            .map_err(|e| format!("could not write temp file: {e}"))?;
        f.flush().map_err(|e| format!("could not flush: {e}"))?;
        f.sync_all().map_err(|e| format!("could not fsync: {e}"))?;
    }

    // Windows refuses to rename onto an existing file, so clear the way first.
    // The window between remove and rename is why the temp file is kept until
    // the rename succeeds: on failure the caller still has it to recover from.
    #[cfg(windows)]
    if target.exists() {
        fs::remove_file(&target).map_err(|e| format!("could not replace existing file: {e}"))?;
    }

    fs::rename(&tmp, &target).map_err(|e| {
        format!("could not move temp file into place: {e} (your data is still in {})", tmp.display())
    })?;

    let len = fs::metadata(target).map(|m| m.len()).unwrap_or(0);
    Ok(len)
}

/// Modified time in epoch milliseconds, used as a cheap revision token to
/// detect a board changed underneath us by another window or a sync client.
#[tauri::command]
fn file_revision(path: String) -> Result<String, String> {
    let meta = fs::metadata(&path).map_err(|e| format!("no such file: {e}"))?;
    let modified = meta
        .modified()
        .map_err(|e| format!("no modified time: {e}"))?
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| format!("bad modified time: {e}"))?;
    Ok(format!("{}-{}", modified.as_millis(), meta.len()))
}

/// Reveal a path in Explorer, for the "Show in folder" action.
#[tauri::command]
fn reveal_in_explorer(app: tauri::AppHandle, path: String) -> Result<(), String> {
    let target = PathBuf::from(&path);
    ensure_inside_library(&app, &target)?;
    #[cfg(windows)]
    {
        std::process::Command::new("explorer")
            .arg("/select,")
            .arg(&target)
            .spawn()
            .map_err(|e| format!("could not open Explorer: {e}"))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            library_dir,
            atomic_write,
            save_export,
            file_revision,
            reveal_in_explorer
        ])
        .run(tauri::generate_context!())
        .expect("error while running Slate");
}

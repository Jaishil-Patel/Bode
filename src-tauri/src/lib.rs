mod peer;

use std::borrow::Cow;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{Emitter, Manager, State};

/// Files handed to Bode by the OS (e.g. "Open with" / file association) that the frontend has not
/// picked up yet.
///
/// Opening several files at once from Explorer launches Bode once per file. The first process
/// becomes the app; the rest arrive through the single-instance plugin, usually before the window's
/// frontend has loaded and is listening for "open-file". Until the frontend asks for its launch
/// files, those paths are queued here rather than emitted into the void.
#[derive(Default)]
struct LaunchFiles(Mutex<PendingOpens>);

#[derive(Default)]
struct PendingOpens {
    paths: Vec<String>,
    /// Set once the frontend has taken the queue; from then on files are emitted directly.
    ready: bool,
}

/*
 * "Trusted page" support for HTML tabs.
 *
 * By default an HTML document is shown in a scriptless sandbox (see HtmlView.tsx). A page that
 * builds itself with JavaScript renders as a blank shell there, so the user can explicitly trust a
 * file — which reloads it through the `bodehtml` custom protocol below instead of `srcdoc`.
 *
 * That buys three things a srcdoc frame can't have: the document gets its OWN origin (so it is not
 * governed by Bode's CSP and its inline scripts run), a real localStorage bucket for that origin,
 * and working relative URLs for sibling images/stylesheets.
 *
 * What keeps it contained:
 * - Only files under a directory the user has explicitly trusted this session are ever served;
 *   the set lives in memory and is never persisted, so trust does not survive a restart.
 * - The served origin is not Bode's, so the page cannot touch the app's DOM or storage.
 * - Tauri injects its IPC bootstrap (and the invoke key that `on_message` checks) into main frames
 *   only, so a page in a subframe cannot call Bode's commands however it is loaded.
 * - The response below carries a CSP that keeps the page offline: it may run its own inline code
 *   but cannot reach the network.
 */
#[derive(Default)]
struct TrustedHtml(Mutex<HashSet<PathBuf>>);

/// Windows canonicalization returns a `\\?\C:\...` extended-length path; strip that prefix so the
/// value reads (and URL-encodes) like a normal path.
fn plain_path(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    s.strip_prefix("//?/").map(str::to_owned).unwrap_or(s)
}

/// Base URL the custom protocol is served from, which differs by platform.
fn protocol_origin() -> &'static str {
    #[cfg(any(windows, target_os = "android"))]
    {
        "http://bodehtml.localhost"
    }
    #[cfg(not(any(windows, target_os = "android")))]
    {
        "bodehtml://localhost"
    }
}

/// Mark an HTML file as trusted for this session and return the URL that serves it. Trust is
/// granted to the file's own directory so that sibling images and stylesheets resolve too.
#[tauri::command]
fn trust_html_file(path: String, state: State<TrustedHtml>) -> Result<String, String> {
    let file = std::fs::canonicalize(&path).map_err(|e| format!("Cannot open {path}: {e}"))?;
    if !file.is_file() {
        return Err(format!("Not a file: {path}"));
    }
    let dir = file
        .parent()
        .ok_or_else(|| format!("{path} has no parent directory"))?
        .to_path_buf();
    state.0.lock().map_err(|_| "trust store poisoned")?.insert(dir);

    // `set_path` percent-encodes whatever the filesystem gave us (spaces, #, ...).
    let mut url = tauri::Url::parse(protocol_origin()).map_err(|e| e.to_string())?;
    url.set_path(&plain_path(&file));
    Ok(url.to_string())
}

/// Content type from the file extension. Only what a local page realistically references.
fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "html" | "htm" | "xhtml" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "txt" | "md" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Appended to trusted HTML documents. The page has its own origin, so key presses inside it never
/// reach Bode's window; this forwards just the fullscreen keys, which is what makes F11 work there
/// the way it does in the sandboxed frame (HtmlView listens for the message), and Ctrl+F, so it
/// opens Bode's find bar rather than the webview's own. It also reports how
/// far the page has scrolled, and scrolls it when asked, so sticky notes drawn over the frame can
/// move with the page. Appending *after* the document, rather than injecting into <head>, keeps the
/// doctype — and so standards mode — intact.
const KEY_FORWARDER: &[u8] = b"<script>(function(){addEventListener('keydown',function(e){\
if((e.ctrlKey||e.metaKey)&&(e.key==='f'||e.key==='F')){e.preventDefault();\
try{top.postMessage({__bode:'key',key:'find'},'*')}catch(_){}return;}\
if(e.key!=='F11'&&e.key!=='Escape')return;\
try{top.postMessage({__bode:'key',key:e.key},'*')}catch(_){}\
if(e.key==='F11')e.preventDefault();},true);\
addEventListener('scroll',function(){\
try{top.postMessage({__bode:'scroll',x:scrollX,y:scrollY},'*')}catch(_){}},{passive:true});\
addEventListener('message',function(e){var d=e.data;\
if(e.source===top&&d&&d.__bode==='scrollBy')scrollBy(+d.x||0,+d.y||0);});})();</script>";

/// The find-in-document engine, appended to a trusted page after the key forwarder. The page is
/// on its own origin, so Bode cannot reach into it to search: the page searches itself when Bode
/// asks by message, and replies with only a match count. It is the very file the app uses for its
/// own tabs, so a trusted page finds exactly what a sandboxed one would.
const FIND_ENGINE: &[u8] = include_bytes!("../../src/search/findEngine.js");

/// Whether a request is for a document to display, as opposed to a subresource or something the
/// page fetched itself — only the former should get the key forwarder appended. An engine that
/// sends no `Sec-Fetch-Dest` counts as a document: a stray script tag is a far smaller problem
/// than a fullscreen key that silently does nothing.
fn is_document_request(request: &tauri::http::Request<Vec<u8>>) -> bool {
    request
        .headers()
        .get("Sec-Fetch-Dest")
        .and_then(|v| v.to_str().ok())
        .map_or(true, |d| matches!(d, "document" | "iframe" | "frame"))
}

fn deny(status: u16, msg: &str) -> tauri::http::Response<Cow<'static, [u8]>> {
    tauri::http::Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .body(Cow::Owned(msg.as_bytes().to_vec()))
        .unwrap()
}

/// Serve a file for a trusted HTML page. Anything outside a trusted directory is refused, so the
/// protocol can't be used as a general "read any file" bridge even by a page we did serve.
fn serve_trusted_html<R: tauri::Runtime>(
    ctx: tauri::UriSchemeContext<'_, R>,
    request: tauri::http::Request<Vec<u8>>,
) -> tauri::http::Response<Cow<'static, [u8]>> {
    let raw = request.uri().path().trim_start_matches('/');
    let decoded = percent_encoding::percent_decode_str(raw).decode_utf8_lossy();

    // Canonicalize before the check so `..` segments and symlinks can't walk out of a trusted dir.
    let file = match std::fs::canonicalize(PathBuf::from(decoded.as_ref())) {
        Ok(p) => p,
        Err(_) => return deny(404, "Not found"),
    };

    let state = ctx.app_handle().state::<TrustedHtml>();
    let trusted = match state.0.lock() {
        Ok(g) => g.iter().any(|dir| file.starts_with(dir)),
        Err(_) => false,
    };
    if !trusted {
        return deny(403, "This file is not part of a trusted page.");
    }

    let mut body = match std::fs::read(&file) {
        Ok(b) => b,
        Err(_) => return deny(404, "Not found"),
    };

    let mime = mime_for(&file);
    if mime.starts_with("text/html") && is_document_request(&request) {
        body.extend_from_slice(KEY_FORWARDER);
        body.extend_from_slice(b"<script>");
        body.extend_from_slice(FIND_ENGINE);
        body.extend_from_slice(b"</script>");
    }

    tauri::http::Response::builder()
        .status(200)
        .header("Content-Type", mime)
        // The page may run its own inline code, but only against itself — no network, no framing
        // of anything else. This is the document's own policy; Bode's CSP does not apply here.
        .header(
            "Content-Security-Policy",
            "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; \
             img-src 'self' data: blob:; media-src 'self' data: blob:; \
             font-src 'self' data:; connect-src 'self' data: blob:; \
             frame-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'none'",
        )
        // Saving an edit rewrites the file in place, so the frame must never serve a stale copy.
        .header("Cache-Control", "no-store")
        .body(Cow::Owned(body))
        .unwrap()
}

/// Every CLI/argv entry that looks like a real, openable path (skipping flags). The caller is
/// responsible for dropping argv[0] (the program path) first.
fn existing_paths<I: IntoIterator<Item = String>>(args: I) -> Vec<String> {
    args.into_iter()
        .filter(|a| !a.starts_with('-') && std::path::Path::new(a).exists())
        .collect()
}

/// Read a file's raw bytes. Used by the frontend to hand PDF data to PDF.js.
/// A dedicated command avoids wiring broad filesystem-scope permissions for arbitrary paths.
#[tauri::command]
fn read_file_bytes(path: String) -> Result<Vec<u8>, String> {
    std::fs::read(&path).map_err(|e| format!("Failed to read {path}: {e}"))
}

/// Write raw bytes to a file. Used to save an exported (flattened) PDF chosen via a save dialog.
/// A dedicated command keeps filesystem access narrow, matching `read_file_bytes`.
#[tauri::command]
fn write_file_bytes(path: String, bytes: Vec<u8>) -> Result<(), String> {
    std::fs::write(&path, bytes).map_err(|e| format!("Failed to write {path}: {e}"))
}

/*
 * Fonts installed on this computer, for text boxes written in a document's own font.
 *
 * A PDF names its fonts by PostScript name ("Calibri-Bold", "ABCDEF+TimesNewRomanPSMT"). The font
 * the document carries is usually cut down to the letters it already uses, so new writing is
 * better set in the full font, when this computer has it. Found by PostScript name first (exact),
 * then by family and style.
 */
fn font_key(name: &str) -> String {
    // The subset tag, then anything that is not a letter or digit: "ABCDEF+Arial,Bold" -> "arialbold".
    let name = match name.split_once('+') {
        Some((tag, rest)) if tag.len() == 6 && tag.chars().all(|c| c.is_ascii_uppercase()) => rest,
        _ => name,
    };
    // pdf-lib tags the end instead: "ArialMT-9742".
    let name = match name.rsplit_once('-') {
        Some((head, tail)) if tail.len() >= 3 && tail.chars().all(|c| c.is_ascii_digit()) => head,
        _ => name,
    };
    name.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_lowercase()
}

fn font_db() -> &'static fontdb::Database {
    static DB: std::sync::OnceLock<fontdb::Database> = std::sync::OnceLock::new();
    DB.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        db
    })
}

/// One font out of a collection (.ttc) as a font file of its own, which is all a PDF can embed.
fn font_from_collection(data: &[u8], index: u32) -> Option<Vec<u8>> {
    let be32 = |o: usize| -> Option<u32> { Some(u32::from_be_bytes(data.get(o..o + 4)?.try_into().ok()?)) };
    let be16 = |o: usize| -> Option<u16> { Some(u16::from_be_bytes(data.get(o..o + 2)?.try_into().ok()?)) };
    if data.get(0..4)? != b"ttcf" {
        return Some(data.to_vec()); // already a single font
    }
    let start = be32(12 + 4 * index as usize)? as usize;
    let tables = be16(start + 4)? as usize;
    let header = 12 + 16 * tables;
    let mut out = Vec::new();
    out.extend_from_slice(data.get(start..start + 12)?);
    out.resize(header, 0);
    for t in 0..tables {
        let rec = start + 12 + 16 * t;
        let (offset, length) = (be32(rec + 8)? as usize, be32(rec + 12)? as usize);
        let at = out.len();
        out.extend_from_slice(data.get(offset..offset + length)?);
        while out.len() % 4 != 0 {
            out.push(0);
        }
        let dir = 12 + 16 * t;
        out[dir..dir + 8].copy_from_slice(data.get(rec..rec + 8)?); // tag and checksum
        out[dir + 8..dir + 12].copy_from_slice(&(at as u32).to_be_bytes());
        out[dir + 12..dir + 16].copy_from_slice(&(length as u32).to_be_bytes());
    }
    Some(out)
}

/// One installed font family and its faces, for the font menu.
#[derive(serde::Serialize)]
struct FontFamilyInfo {
    family: String,
    faces: Vec<FontFaceInfo>,
}

#[derive(serde::Serialize)]
struct FontFaceInfo {
    postscript: String,
    bold: bool,
    italic: bool,
}

/// Every font family installed on this computer, alphabetically, each with its faces.
#[tauri::command]
async fn list_fonts() -> Vec<FontFamilyInfo> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut by_family: std::collections::BTreeMap<String, FontFamilyInfo> = Default::default();
        for face in font_db().faces() {
            // The family's own name, in English where it has one: the first listed otherwise.
            let Some((family, _)) = face
                .families
                .iter()
                .find(|(_, lang)| *lang == fontdb::Language::English_UnitedStates)
                .or(face.families.first())
            else {
                continue;
            };
            // Hidden system faces start with a dot or "@" (vertical CJK variants): not for typing.
            if family.starts_with('.') || family.starts_with('@') || face.post_script_name.is_empty() {
                continue;
            }
            let entry = by_family.entry(family.to_lowercase()).or_insert_with(|| FontFamilyInfo {
                family: family.clone(),
                faces: Vec::new(),
            });
            let info = FontFaceInfo {
                postscript: face.post_script_name.clone(),
                bold: face.weight.0 >= 600,
                italic: face.style != fontdb::Style::Normal,
            };
            if !entry.faces.iter().any(|f| f.postscript == info.postscript) {
                entry.faces.push(info);
            }
        }
        by_family.into_values().collect()
    })
    .await
    .unwrap_or_default()
}

/// The installed font a document's font names, as font-file bytes; empty when there is none.
#[tauri::command]
async fn system_font(postscript: String, family: String, bold: bool, italic: bool) -> tauri::ipc::Response {
    let found = tauri::async_runtime::spawn_blocking(move || {
        let db = font_db();
        let want = font_key(&postscript);
        let fam = font_key(&family);
        let exact = db.faces().find(|f| !want.is_empty() && font_key(&f.post_script_name) == want);
        let face = exact.or_else(|| {
            db.faces()
                .filter(|f| !fam.is_empty() && f.families.iter().any(|(n, _)| font_key(n) == fam))
                .min_by_key(|f| {
                    let weight = (f.weight.0 as i32 - if bold { 700 } else { 400 }).abs();
                    let slant = (f.style != fontdb::Style::Normal) != italic;
                    weight + if slant { 1000 } else { 0 }
                })
        })?;
        db.with_face_data(face.id, |data, index| font_from_collection(data, index)).flatten()
    })
    .await
    .ok()
    .flatten();
    tauri::ipc::Response::new(found.unwrap_or_default())
}

/// Decrypt a password-protected PDF and return the bytes of an unencrypted copy. The frontend
/// hands us the original file bytes plus the password the user already unlocked the document with,
/// so we can write a plaintext copy that opens without any password.
#[tauri::command]
fn decrypt_pdf(bytes: Vec<u8>, password: String) -> Result<Vec<u8>, String> {
    // Loading with the password authenticates and decrypts the objects in memory.
    let opts = lopdf::LoadOptions::with_password(&password);
    let mut doc = lopdf::Document::load_mem_with_options(&bytes, opts)
        .map_err(|e| format!("Could not unlock this PDF: {e}"))?;

    // Strip all encryption so the saved copy needs no password: drop the in-memory encryption
    // state (otherwise save_to would re-encrypt) and remove the trailer's /Encrypt reference.
    doc.encryption_state = None;
    doc.trailer.remove(b"Encrypt");

    let mut out = Vec::new();
    doc.save_to(&mut out)
        .map_err(|e| format!("Could not write the unlocked PDF: {e}"))?;
    Ok(out)
}

/*
 * Dragging a tab between windows.
 *
 * A tab torn out of the strip is dropped somewhere on the desktop, and only the backend knows what
 * is under that point — a webview cannot see past its own window, and HTML drag-and-drop does not
 * cross OS windows. So the frontend reports where the pointer was released and asks these two
 * questions: is another Bode window there, and if so, please hand it this document.
 */

/// Label of another Bode window whose frame contains the given physical screen point, if any.
/// `exclude` is the dragging window's own label — dropping a tab back on its own window is a
/// no-op, not a hand-off.
#[tauri::command]
fn window_at_point(app: tauri::AppHandle, x: i32, y: i32, exclude: String) -> Option<String> {
    // A focused window is the one most likely to be on top where frames overlap, and the stacking
    // order itself isn't something Tauri exposes. Check it first, then everything else.
    let mut labels: Vec<String> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, w)| *label != exclude && !w.is_minimized().unwrap_or(false))
        .filter(|(_, w)| {
            match (w.outer_position(), w.outer_size()) {
                (Ok(p), Ok(s)) => {
                    x >= p.x && y >= p.y && x < p.x + s.width as i32 && y < p.y + s.height as i32
                }
                _ => false,
            }
        })
        .map(|(label, _)| label)
        .collect();
    labels.sort_by_key(|label| {
        let focused = app
            .get_webview_window(label)
            .and_then(|w| w.is_focused().ok())
            .unwrap_or(false);
        (!focused, label.clone())
    });
    labels.into_iter().next()
}

/// Hand a document to another Bode window and bring that window forward, on the same event the
/// OS uses to open a file into a running Bode.
#[tauri::command]
fn send_file_to_window(app: tauri::AppHandle, label: String, path: String) -> Result<(), String> {
    let win = app
        .get_webview_window(&label)
        .ok_or_else(|| format!("No window named {label}"))?;
    // Desktop only: `unminimize` does not exist on Android, which has no minimised state for a
    // window to be in. It matters on desktop — handing a document to a minimised window would
    // otherwise open it somewhere the user cannot see.
    #[cfg(desktop)]
    let _ = win.unminimize();
    let _ = win.set_focus();
    win.emit("open-file", path).map_err(|e| e.to_string())
}

/// Return the paths Bode was launched with, plus any that arrived while the frontend was loading
/// (consumed once). Later arrivals are emitted as "open-file" instead.
#[tauri::command]
fn take_launch_files(state: State<LaunchFiles>) -> Vec<String> {
    match state.0.lock() {
        Ok(mut g) => {
            g.ready = true;
            std::mem::take(&mut g.paths)
        }
        Err(_) => Vec::new(),
    }
}

/// Tint the native window title bar (Windows 11) to match the app theme, so it doesn't
/// inherit the OS accent colour. `caption`/`text` are 0x00BBGGRR COLORREF values.
#[cfg(windows)]
fn apply_caption(window: &tauri::WebviewWindow, caption: u32, text: u32) {
    use windows_sys::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR,
    };
    if let Ok(hwnd) = window.hwnd() {
        unsafe {
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_CAPTION_COLOR as u32,
                &caption as *const u32 as *const core::ffi::c_void,
                4,
            );
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_TEXT_COLOR as u32,
                &text as *const u32 as *const core::ffi::c_void,
                4,
            );
            // Match the thin window border so it doesn't show the OS accent either.
            DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_BORDER_COLOR as u32,
                &caption as *const u32 as *const core::ffi::c_void,
                4,
            );
        }
    }
}

// Only the Windows caption code consumes this, so it's dead weight on every other target.
#[cfg(windows)]
#[inline]
fn colorref(r: u8, g: u8, b: u8) -> u32 {
    (r as u32) | ((g as u32) << 8) | ((b as u32) << 16)
}

/*
 * The native half of a window that has no native caption.
 *
 * With `decorations: false` the caption is drawn by the frontend (see TitleBar.tsx). Most of what
 * that costs is handled elsewhere — dragging and double-click to maximise come from
 * `data-tauri-drag-region`, and tao hit-tests the resize edges itself — but three things can only
 * be put right by the window's own message handling, and this subclass is all three.
 *
 * **Snap Layouts.** The tiling flyout that appears when you hover a real maximise button is the
 * shell's, and the shell decides to show it by asking the *window* — WM_NCHITTEST — and being told
 * HTMAXBUTTON. So the window has to answer, and to answer it has to know where the frontend drew
 * the button. WebView2 is a child window covering the client area, so whether the top-level window
 * is asked about a point over the button at all is up to how that child hit-tests it; if the
 * flyout does not appear, that is why.
 *
 * **Caption buttons clickable to the very edge.** Two things sit on top of the buttons' top and
 * right edges. To let an undecorated window be resized, Tauri lays a native child window
 * ("TAURI_DRAG_RESIZE_BORDERS") along the top, straight across minimise, maximise and close, and
 * a press there started a resize instead of a click. Cutting the buttons out of that strip's
 * region was not enough on its own: Tauri rebuilds the region whenever it likes (and stops
 * rebuilding it while maximised), and the JS rect it was cut from is rounded from CSS pixels and
 * could stop a pixel short of the window edge. So the strip is subclassed too and simply declines
 * the hit over the buttons (HTTRANSPARENT), and the reported rects are snapped to the edges they
 * sit against. If a press over a button reaches the top-level window instead — tao answers HTTOP
 * along the top edge, and WebView2 can hand edge hits to its parent — it is answered here as that
 * button (HTMINBUTTON / HTMAXBUTTON / HTCLOSE) and acted on when released, as a real caption
 * button would be. None of this changes what a click on the page does: these arms only fire for
 * messages the shell itself sent the top-level window.
 *
 * **Fullscreen that covers the taskbar.** tao sizes a *maximised* undecorated window's client area
 * to the monitor's work area, so it does not sit under the taskbar — and it checks for maximised
 * before it checks for fullscreen. A window taken fullscreen from maximised stays maximised
 * underneath, so its document stopped a taskbar's height short of the bottom of the screen. While
 * fullscreen, the client area is given the whole window instead.
 */
#[cfg(windows)]
mod caption {
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
    use windows_sys::Win32::Graphics::Gdi::{
        CombineRgn, CreateRectRgn, DeleteObject, GetWindowRgn, OffsetRect, ScreenToClient,
        SetWindowRgn, ERROR, RGN_DIFF,
    };
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowExW, GetClientRect, GetParent, GetWindowLongW, IsZoomed, PostMessageW,
        ShowWindow, GWL_STYLE, HTCLIENT, HTCLOSE, HTMAXBUTTON, HTMINBUTTON, HTTOP, HTTRANSPARENT,
        SW_MAXIMIZE, SW_MINIMIZE, SW_RESTORE, WM_CLOSE, WM_NCCALCSIZE, WM_NCHITTEST,
        WM_NCLBUTTONDOWN, WM_NCLBUTTONUP, WM_SIZE, WS_THICKFRAME,
    };

    /// Where each window's caption buttons are, in client pixels.
    #[derive(Clone, Copy)]
    struct Caption {
        min: RECT,
        max: RECT,
        close: RECT,
        /// All three together: what is kept clear of Tauri's resize strip.
        controls: RECT,
        /// Client width when these were measured. The buttons are pinned to the right edge, so on a
        /// resize they move by exactly the change in width — known here before the page re-reports.
        client_w: i32,
    }

    /// Keyed by HWND: every window draws its own caption, and the buttons sit at the right edge, so
    /// two windows of different widths do not share a rect.
    fn rects() -> &'static Mutex<HashMap<isize, Caption>> {
        static RECTS: OnceLock<Mutex<HashMap<isize, Caption>>> = OnceLock::new();
        RECTS.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Arbitrary but fixed ids; re-subclassing with the same pair is a no-op update rather than a
    /// second subclass, which is what makes it safe to call on every rect report.
    const SUBCLASS_ID: usize = 0xB0DE;
    const STRIP_SUBCLASS_ID: usize = 0xB0DF;

    /// This window's caption rects as they stand now, shifted for any resize since they were
    /// reported.
    unsafe fn current(hwnd: HWND) -> Option<Caption> {
        let mut c = rects().lock().ok()?.get(&(hwnd as isize)).copied()?;
        let dx = client_width(hwnd) - c.client_w;
        for r in [&mut c.min, &mut c.max, &mut c.close, &mut c.controls] {
            OffsetRect(r, dx, 0);
        }
        Some(c)
    }

    /// The screen point a hit-test message carries, in `hwnd`'s client coordinates.
    unsafe fn client_point(hwnd: HWND, lparam: LPARAM) -> Option<POINT> {
        // lparam carries screen coordinates as two signed 16-bit halves.
        let mut pt = POINT {
            x: (lparam & 0xFFFF) as i16 as i32,
            y: ((lparam >> 16) & 0xFFFF) as i16 as i32,
        };
        (ScreenToClient(hwnd, &mut pt) != 0).then_some(pt)
    }

    fn contains(r: RECT, pt: POINT) -> bool {
        pt.x >= r.left && pt.x < r.right && pt.y >= r.top && pt.y < r.bottom
    }

    /// tao takes the thick frame away for fullscreen and puts it back after; nothing else in Bode
    /// removes it, so its absence is how fullscreen is recognised from inside the window procedure.
    unsafe fn sizable(hwnd: HWND) -> bool {
        (GetWindowLongW(hwnd, GWL_STYLE) as u32) & WS_THICKFRAME != 0
    }

    unsafe extern "system" fn proc_(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        match msg {
            // Returning 0 without touching the proposed rect makes the client area the whole
            // window, which in fullscreen is the whole monitor. Anything else goes to tao as before.
            WM_NCCALCSIZE if wparam != 0 && IsZoomed(hwnd) != 0 && !sizable(hwnd) => 0,
            WM_NCHITTEST => {
                let hit = DefSubclassProc(hwnd, msg, wparam, lparam);
                // Only a plain client hit, or tao's top resize band, is ever upgraded. Any other
                // edge tao claimed must be left exactly as it decided.
                if hit != HTCLIENT as LRESULT && hit != HTTOP as LRESULT {
                    return hit;
                }
                let (Some(pt), Some(c)) = (client_point(hwnd, lparam), current(hwnd)) else {
                    return hit;
                };
                if contains(c.max, pt) {
                    HTMAXBUTTON as LRESULT
                } else if contains(c.min, pt) {
                    HTMINBUTTON as LRESULT
                } else if contains(c.close, pt) {
                    HTCLOSE as LRESULT
                } else {
                    hit
                }
            }
            // Swallowed so the default handler does not draw its own pressed caption button over
            // ours; the action happens on release, as it does for a real caption button.
            WM_NCLBUTTONDOWN
                if matches!(wparam as u32, HTMINBUTTON | HTMAXBUTTON | HTCLOSE) =>
            {
                0
            }
            WM_NCLBUTTONUP if wparam == HTMAXBUTTON as WPARAM => {
                ShowWindow(hwnd, if IsZoomed(hwnd) != 0 { SW_RESTORE } else { SW_MAXIMIZE });
                0
            }
            WM_NCLBUTTONUP if wparam == HTMINBUTTON as WPARAM => {
                ShowWindow(hwnd, SW_MINIMIZE);
                0
            }
            // Through WM_CLOSE, so tao raises the same close-requested event the frontend's button
            // leads to.
            WM_NCLBUTTONUP if wparam == HTCLOSE as WPARAM => {
                PostMessageW(hwnd, WM_CLOSE, 0, 0);
                0
            }
            WM_SIZE => {
                // Tauri's own subclass, further down the chain, redraws the resize strip here.
                let res = DefSubclassProc(hwnd, msg, wparam, lparam);
                clear_buttons_from_resize_strip(hwnd);
                res
            }
            _ => DefSubclassProc(hwnd, msg, wparam, lparam),
        }
    }

    /// Tauri's resize strip, declining any hit over the caption buttons — and every hit while the
    /// window is fullscreen, where there is nothing to resize and the strip would otherwise eat
    /// presses along the top of the document.
    unsafe extern "system" fn strip_proc(
        strip: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == WM_NCHITTEST {
            let parent = GetParent(strip);
            if !parent.is_null() {
                let over_buttons = client_point(parent, lparam)
                    .zip(current(parent))
                    .is_some_and(|(pt, c)| contains(c.controls, pt));
                if over_buttons || !sizable(parent) {
                    return HTTRANSPARENT as LRESULT;
                }
            }
        }
        DefSubclassProc(strip, msg, wparam, lparam)
    }

    /// Cut the caption buttons out of Tauri's resize strip, and make sure the strip is subclassed
    /// (it is recreated if resizing is switched off and on, which drops our subclass with it).
    unsafe fn clear_buttons_from_resize_strip(hwnd: HWND) {
        let class: Vec<u16> = "TAURI_DRAG_RESIZE_BORDERS\0".encode_utf16().collect();
        let strip = FindWindowExW(hwnd, std::ptr::null_mut(), class.as_ptr(), std::ptr::null());
        if strip.is_null() {
            return; // resizing off, or not an undecorated window
        }
        SetWindowSubclass(strip, Some(strip_proc), STRIP_SUBCLASS_ID, 0);
        let Some(caption) = current(hwnd) else {
            return;
        };
        let controls = caption.controls;
        // The strip sits at the client origin, so client coordinates are its own coordinates.
        let region = CreateRectRgn(0, 0, 0, 0);
        if GetWindowRgn(strip, region) == ERROR {
            DeleteObject(region);
            return;
        }
        let hole = CreateRectRgn(controls.left, controls.top, controls.right, controls.bottom);
        CombineRgn(region, region, hole, RGN_DIFF);
        DeleteObject(hole);
        // On success the system owns `region`; only a failed call leaves it ours to free.
        if SetWindowRgn(strip, region, 1) == 0 {
            DeleteObject(region);
        }
    }

    unsafe fn client_width(hwnd: HWND) -> i32 {
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        GetClientRect(hwnd, &mut r);
        r.right - r.left
    }

    /// Record where the frontend drew the caption buttons, and make sure we are subclassed.
    pub fn set_rects(hwnd: HWND, min: [i32; 4], max: [i32; 4], close: [i32; 4], controls: [i32; 4]) {
        let client_w = unsafe { client_width(hwnd) };
        /*
         * Measured in CSS pixels and rounded to physical ones, so a button flush with the top or
         * right edge can come out a pixel short of it — exactly the pixel a flick of the mouse into
         * the corner lands on. Anything within half a button of an edge is taken to be against it.
         */
        let rect = |[x, y, w, h]: [i32; 4]| {
            let slack = h / 2;
            RECT {
                left: x,
                top: if y <= slack { 0 } else { y },
                right: if client_w - (x + w) <= slack { client_w } else { x + w },
                bottom: y + h,
            }
        };
        if let Ok(mut m) = rects().lock() {
            m.insert(
                hwnd as isize,
                Caption {
                    min: rect(min),
                    max: rect(max),
                    close: rect(close),
                    controls: rect(controls),
                    client_w,
                },
            );
        }
        unsafe {
            SetWindowSubclass(hwnd, Some(proc_), SUBCLASS_ID, 0);
            // The strip already exists by now; don't wait for the next resize to clear it.
            clear_buttons_from_resize_strip(hwnd);
        }
    }

    /// Drop a closed window's rect so the map does not grow for the life of the process.
    pub fn forget(hwnd: HWND) {
        if let Ok(mut m) = rects().lock() {
            m.remove(&(hwnd as isize));
        }
    }
}

/// Report where the caption buttons are, in physical pixels relative to the window's client area:
/// each button on its own, and `controls` for the three together. Each is [x, y, w, h].
///
/// Called by TitleBar.tsx whenever the caption is laid out or the window resized. Only Windows has
/// anything to do with it; everywhere else the frontend buttons are the entire mechanism.
#[tauri::command]
fn set_caption_button_rect(
    window: tauri::WebviewWindow,
    min: [i32; 4],
    max: [i32; 4],
    close: [i32; 4],
    controls: [i32; 4],
) {
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        caption::set_rects(hwnd.0 as _, min, max, close, controls);
    }
    #[cfg(not(windows))]
    let _ = (window, min, max, close, controls);
}

/// Set the title bar background + text colours from RGB (called by the frontend per theme).
#[tauri::command]
fn set_titlebar_color(window: tauri::WebviewWindow, r: u8, g: u8, b: u8, tr: u8, tg: u8, tb: u8) {
    #[cfg(windows)]
    apply_caption(&window, colorref(r, g, b), colorref(tr, tg, tb));
    #[cfg(not(windows))]
    let _ = (window, r, g, b, tr, tg, tb);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // CLI args that look like real paths are files to open (cold start).
    let launch_paths = existing_paths(std::env::args().skip(1));

    let builder = tauri::Builder::default();

    // Single-instance must be registered before any other plugin. When the OS launches Bode
    // again (e.g. opening a PDF while it's already running), this fires in the EXISTING process
    // with the new argv and the second process exits — so the file lands in the open window
    // instead of spawning another one. Desktop-only (no mobile support).
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        let paths = existing_paths(argv.into_iter().skip(1)); // argv[0] is the exe path
        // Bring an existing window forward — prefer "main", else any surviving window (in
        // "windows" open-mode the original "main" may have been closed).
        let target = app
            .get_webview_window("main")
            .or_else(|| app.webview_windows().into_values().next());
        if let Some(win) = target {
            let _ = win.unminimize();
            let _ = win.set_focus();
            // Still loading: queue the files for the frontend to take with its launch files.
            if let Ok(mut pending) = app.state::<LaunchFiles>().0.lock() {
                if !pending.ready {
                    pending.paths.extend(paths);
                    return;
                }
            }
            // Emit to exactly ONE window; app.emit() would broadcast and double-open the file.
            for p in paths {
                let _ = win.emit("open-file", p);
            }
        }
    }));

    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .manage(LaunchFiles(Mutex::new(PendingOpens { paths: launch_paths, ready: false })))
        .manage(TrustedHtml::default())
        .manage(peer::commands::Nearby::default())
        .register_uri_scheme_protocol("bodehtml", serve_trusted_html)
        .invoke_handler(tauri::generate_handler![
            read_file_bytes,
            write_file_bytes,
            system_font,
            list_fonts,
            decrypt_pdf,
            take_launch_files,
            trust_html_file,
            window_at_point,
            send_file_to_window,
            set_titlebar_color,
            set_caption_button_rect,
            peer::commands::nearby_status,
            peer::commands::nearby_start_sharing,
            peer::commands::nearby_stop_sharing,
            peer::commands::nearby_begin_pairing,
            peer::commands::nearby_cancel_pairing,
            peer::commands::nearby_ack_pairing,
            peer::commands::nearby_pair,
            peer::commands::nearby_unpair,
            peer::commands::nearby_rename,
            peer::commands::nearby_list,
            peer::commands::nearby_fetch,
            peer::commands::nearby_cancel,
            peer::commands::nearby_pin,
            peer::commands::nearby_cache_list,
            peer::commands::nearby_cache_remove,
            peer::commands::nearby_push,
            peer::commands::nearby_set_inbox,
            peer::commands::nearby_publish_state,
            peer::commands::nearby_take_received,
            peer::commands::nearby_sync_state
        ])
        // A tear-off window is a real OS window that can be closed on its own, so the caption rect
        // it registered has to go with it rather than sit in the map for the life of the process.
        .on_window_event(|_window, _event| {
            #[cfg(windows)]
            if matches!(_event, tauri::WindowEvent::Destroyed) {
                if let Ok(hwnd) = _window.hwnd() {
                    caption::forget(hwnd.0 as _);
                }
            }
        })
        .setup(|app| {
            if let Some(window) = app.get_webview_window("main") {
                // Devtools are available in a debug build but no longer opened for you. Chromium
                // draws a dimensions readout in the top-right corner of the viewport whenever the
                // window resizes while they are open, and with the caption drawn by the page that
                // readout lands squarely on top of minimise, maximise and close. Open them with
                // F12 when they are wanted.
                //
                // Default dark title bar so it never flashes the OS accent before the
                // frontend applies the active theme's colours.
                #[cfg(windows)]
                apply_caption(&window, colorref(0x1a, 0x1b, 0x1e), colorref(0xe6, 0xe7, 0xea));
                // Every use above is compiled out on a mobile release build; keep it "used" there.
                #[cfg(not(any(debug_assertions, windows)))]
                let _ = window;
            }
            // Resume a share from the last session. A no-op for anyone who has never shared, so
            // this costs nothing — no key, no socket, no firewall prompt — until it is wanted.
            peer::commands::restore_sharing(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running Bode")
        .run(|app, event| {
            // Stop the mDNS daemon before the process unwinds. Its background thread outlives a
            // plain drop, and tearing the app down around a running thread is what produces a
            // native abort at exit rather than a clean quit.
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(nearby) = app.try_state::<peer::commands::Nearby>() {
                    peer::commands::shutdown(&nearby);
                }
            }
        });
}

#[cfg(test)]
mod font_tests {
    use super::*;

    #[test]
    fn font_names_compare_without_subset_tags_or_punctuation() {
        assert_eq!(font_key("ABCDEF+TimesNewRomanPS-BoldMT"), "timesnewromanpsboldmt");
        assert_eq!(font_key("Arial,Bold"), "arialbold");
        assert_eq!(font_key("Times New Roman"), "timesnewroman");
        // Only a six-capital tag is a subset tag.
        assert_eq!(font_key("Ab+Cd"), "abcd");
        assert_eq!(font_key("ArialMT-9742"), "arialmt");
    }

    /// Needs the fonts every Windows install has; elsewhere there is nothing to find.
    #[cfg(windows)]
    #[test]
    fn finds_installed_fonts_and_splits_collections() {
        let find = |ps: &str, fam: &str, bold: bool| {
            let db = font_db();
            let want = font_key(ps);
            let fam = font_key(fam);
            let face = db
                .faces()
                .find(|f| font_key(&f.post_script_name) == want)
                .or_else(|| {
                    db.faces().find(|f| {
                        f.families.iter().any(|(n, _)| font_key(n) == fam) && (f.weight.0 >= 600) == bold
                    })
                })?;
            db.with_face_data(face.id, |d, i| font_from_collection(d, i)).flatten()
        };
        let arial = find("ABCDEF+Arial-BoldMT", "", true).expect("Arial Bold is installed");
        let mut one = fontdb::Database::new();
        one.load_font_data(arial);
        assert_eq!(one.faces().next().unwrap().post_script_name, "Arial-BoldMT");

        // Cambria ships in a collection with Cambria Math; the split-out font must load alone.
        if let Some(cambria) = find("Cambria", "Cambria", false) {
            assert_ne!(&cambria[0..4], b"ttcf");
            let mut one = fontdb::Database::new();
            one.load_font_data(cambria);
            assert_eq!(one.len(), 1);
            assert_eq!(one.faces().next().unwrap().post_script_name, "Cambria");
        }
    }
}

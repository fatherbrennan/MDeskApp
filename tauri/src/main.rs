#![windows_subsystem = "windows"]

mod consent;
mod dialog;

use std::{
    borrow::Cow,
    cell::RefCell,
    collections::{HashSet, VecDeque},
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use consent::{Grants, Prompt, RequestKey};
use tauri::{
    AppHandle, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    http::{HeaderMap, HeaderValue, StatusCode, header::CACHE_CONTROL},
    webview::{NewWindowResponse, PlatformWebview},
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows_core::{Error, HRESULT, HSTRING, Interface, PCWSTR, PWSTR, w};

struct Attempt {
    args: ICoreWebView2WebResourceRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
    key: Option<RequestKey>,
    initiator: String,
    file_name: String,
    path: String,
    method: String,
    kind: &'static str,
    needs_file: bool,
    file_step: bool,
    remember: Option<i32>,
}

impl Attempt {
    fn complete(
        self,
        allow: bool,
        denial: &ICoreWebView2WebResourceResponse,
    ) -> windows_core::Result<()> {
        unsafe {
            if !allow {
                self.args.SetResponse(denial)?;
            }
            self.deferral.Complete()
        }
    }

    fn prompt(&self, owner: isize) -> Prompt {
        Prompt {
            owner,
            page: if self.file_step {
                self.file_name.clone()
            } else {
                self.initiator.clone()
            },
            origin: self
                .key
                .as_ref()
                .map(RequestKey::origin)
                .unwrap_or_default(),
            method: self.method.clone(),
            path: self.path.clone(),
            kind: if self.file_step { "file" } else { self.kind },
        }
    }
}

struct Session {
    app: AppHandle,
    controller: Option<ICoreWebView2Controller>,
    core: Option<ICoreWebView2>,
    _environment: ICoreWebView2Environment5,
    denial: ICoreWebView2WebResourceResponse,
    owner: isize,
    queue: VecDeque<Attempt>,
    active: Option<Attempt>,
    grants: Grants,
    canceled: Arc<AtomicBool>,
    prompt_running: bool,
    close_code: Option<i32>,
    closing_requests: Vec<(
        ICoreWebView2WebResourceRequestedEventArgs,
        ICoreWebView2Deferral,
    )>,
    awaiting_blank: bool,
    blank_committed: bool,
    awaiting_browser_exit: bool,
}

thread_local! {
    static SESSION: RefCell<Option<Session>> = const { RefCell::new(None) };
}

fn fail() -> Error {
    Error::from_hresult(HRESULT(0x80004005_u32 as i32))
}

fn complete(attempt: Attempt, allow: bool) {
    let denial = SESSION.with_borrow(|session| session.as_ref().map(|s| s.denial.clone()));
    if let Some(denial) = denial {
        if attempt.complete(allow, &denial).is_err() {
            close(1);
        }
    }
}

enum Work {
    Allow(Attempt),
    Prompt(AppHandle, Arc<AtomicBool>, Prompt),
}

fn pump() {
    loop {
        let work = SESSION.with_borrow_mut(|session| {
            let session = session.as_mut()?;
            if session.close_code.is_some() || session.prompt_running {
                return None;
            }
            let mut attempt = session.queue.pop_front()?;
            if !attempt.file_step
                && attempt
                    .key
                    .as_ref()
                    .is_some_and(|key| session.grants.allows(key))
            {
                if !attempt.needs_file {
                    return Some(Work::Allow(attempt));
                }
                attempt.file_step = true;
            }
            let input = attempt.prompt(session.owner);
            session.active = Some(attempt);
            session.prompt_running = true;
            Some(Work::Prompt(
                session.app.clone(),
                session.canceled.clone(),
                input,
            ))
        });
        match work {
            None => return,
            Some(Work::Allow(attempt)) => complete(attempt, true),
            Some(Work::Prompt(app, canceled, input)) => {
                thread::spawn(move || {
                    let result = dialog::ask(input, &canceled);
                    let _ = app.run_on_main_thread(move || finish_prompt(result));
                });
                return;
            }
        }
    }
}

fn finish_prompt(decision: Option<i32>) {
    let state = SESSION.with_borrow_mut(|session| {
        let session = session.as_mut()?;
        session.prompt_running = false;
        if session.close_code.is_some() {
            return Some((true, None));
        }
        let mut attempt = session.active.take()?;
        let allow = if attempt.file_step {
            decision == Some(71)
        } else {
            attempt.remember = decision.filter(|code| matches!(code, 72 | 73));
            matches!(decision, Some(71 | 72 | 73))
        };
        if allow && !attempt.file_step && attempt.needs_file {
            attempt.file_step = true;
            session.queue.push_front(attempt);
            return Some((false, None));
        }
        if allow {
            if let Some(key) = &attempt.key {
                match attempt.remember {
                    Some(72) => session.grants.remember_request(key),
                    Some(73) => session.grants.remember_origin(key),
                    _ => {}
                }
            }
        }
        Some((false, Some((attempt, allow))))
    });
    match state {
        Some((true, _)) => stop_and_exit(),
        Some((false, result)) => {
            if let Some((attempt, allow)) = result {
                complete(attempt, allow);
            }
            pump();
        }
        None => {}
    }
}

fn close(code: i32) {
    let shutdown = SESSION.with_borrow_mut(|session| {
        let session = session.as_mut()?;
        if session.close_code.is_some() {
            return None;
        }
        session.close_code = Some(code);
        session.canceled.store(true, Ordering::Relaxed);
        session.grants = Grants::default();
        Some((
            session
                .queue
                .iter()
                .chain(session.active.iter())
                .map(|attempt| attempt.args.clone())
                .collect::<Vec<_>>(),
            session.denial.clone(),
            session.core.clone()?,
        ))
    });
    if let Some((held, denial, core)) = shutdown {
        unsafe {
            // Completing a deferral can resume site code before WebView2 stops loading.
            for args in held {
                let _ = args.SetResponse(&denial);
            }
            let blank = core.clone();
            let _ = core.CallDevToolsProtocolMethod(
                w!("Network.emulateNetworkConditions"),
                w!(r#"{"offline":true,"latency":0,"downloadThroughput":0,"uploadThroughput":0}"#),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, _| {
                    if status.is_ok() {
                        SESSION.with_borrow_mut(|session| {
                            if let Some(session) = session.as_mut() {
                                session.awaiting_blank = true;
                            }
                        });
                        let _ = blank.Navigate(w!("about:blank"));
                    }
                    Ok(())
                })),
            );
        }
    }
}

fn stop_and_exit() {
    let shutdown = SESSION.with_borrow_mut(|session| {
        let session = session.as_mut()?;
        if !session.blank_committed || session.prompt_running {
            return None;
        }
        session.blank_committed = false;
        session.awaiting_browser_exit = true;
        Some((session.core.take(), session.controller.take()?))
    });
    if let Some((core, controller)) = shutdown {
        drop(core);
        unsafe {
            let _ = controller.Close();
        }
    }
}

fn native_header(headers: &ICoreWebView2HttpRequestHeaders, name: PCWSTR) -> Option<String> {
    let mut string = PWSTR::null();
    unsafe {
        headers.GetHeader(name, &mut string).ok()?;
        Some(take_pwstr(string))
    }
}

fn is_live_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
}

fn initiating_page(
    core: Option<ICoreWebView2>,
    headers: &ICoreWebView2HttpRequestHeaders,
) -> String {
    if let Some(referer) =
        native_header(headers, w!("Referer")).and_then(|value| Url::parse(&value).ok())
    {
        let page = consent::page_name(&referer);
        if page != "Current page" {
            return page;
        }
    }
    let mut source = PWSTR::null();
    unsafe {
        core.filter(|core| core.Source(&mut source).is_ok())
            .and_then(|_| Url::parse(&take_pwstr(source)).ok())
            .map(|url| consent::page_name(&url))
            .unwrap_or_else(|| "Current page".into())
    }
}

fn request_kind(
    context: COREWEBVIEW2_WEB_RESOURCE_CONTEXT,
    method: &str,
    document: bool,
) -> &'static str {
    if !matches!(method, "GET" | "HEAD" | "OPTIONS") {
        return "upload";
    }
    if document {
        return "document";
    }
    match context {
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_SCRIPT => "script",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_IMAGE => "image",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_FONT => "font",
        COREWEBVIEW2_WEB_RESOURCE_CONTEXT_STYLESHEET => "style",
        _ => "request",
    }
}

fn inspect_request(
    core: Option<ICoreWebView2>,
    args: ICoreWebView2WebResourceRequestedEventArgs,
    assets: &HashSet<String>,
    app: &AppHandle,
    denial: &ICoreWebView2WebResourceResponse,
) -> windows_core::Result<()> {
    unsafe {
        let request = args.Request()?;
        let mut raw = PWSTR::null();
        request.Uri(&mut raw)?;
        let Ok(url) = Url::parse(&take_pwstr(raw)) else {
            return args.SetResponse(denial);
        };
        let local = consent::bundled(&url);
        let blocked =
            SESSION.with_borrow(|session| session.as_ref().is_none_or(|s| s.close_code.is_some()));
        if blocked && url.as_str() != "about:blank" {
            if let Ok(deferral) = args.GetDeferral() {
                SESSION.with_borrow_mut(|session| {
                    if let Some(session) = session.as_mut() {
                        session.closing_requests.push((args.clone(), deferral));
                    }
                });
            }
            return args.SetResponse(denial);
        }
        if matches!(url.scheme(), "data" | "blob") || url.as_str() == "about:blank" {
            return Ok(());
        }
        if !is_live_url(&url) {
            return args.SetResponse(denial);
        }

        // The response hook still validates bundled assets and blocks service workers.
        if local && option_env!("MDESK_EXAMPLE") == Some("1") {
            return Ok(());
        }
        let headers = request.Headers()?;
        let destination = native_header(&headers, w!("Sec-Fetch-Dest"));
        if !local
            && consent::service_worker(
                native_header(&headers, w!("Service-Worker")).as_deref(),
                destination.as_deref(),
            )
        {
            return args.SetResponse(denial);
        }
        let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
        args.ResourceContext(&mut context)?;
        let document = context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
            || destination.as_deref().is_some_and(consent::document);
        if local && !document {
            return Ok(());
        }
        let local_key = if local {
            let key = consent::resolved_asset(url.path(), assets);
            if key.is_none() {
                return Ok(());
            }
            key
        } else {
            None
        };

        let mut raw_method = PWSTR::null();
        request.Method(&mut raw_method)?;
        let method = take_pwstr(raw_method);
        let kind = request_kind(context, &method, document);
        let file_name = local_key
            .as_ref()
            .map(|key| consent::safe_text(key, 140))
            .unwrap_or_else(|| consent::page_name(&url));
        let deferral = args.GetDeferral()?;
        let attempt = Attempt {
            deferral,
            initiator: initiating_page(core, &headers),
            args,
            key: (!local).then(|| RequestKey::new(url.clone(), method.clone(), context.0)),
            file_name,
            path: consent::safe_text(url.path(), 300),
            method: consent::safe_text(&method, 30),
            kind,
            needs_file: document,
            file_step: local,
            remember: None,
        };
        SESSION.with_borrow_mut(|session| {
            if let Some(session) = session.as_mut() {
                session.queue.push_back(attempt);
            }
        });
        let _ = app.run_on_main_thread(pump);
        Ok(())
    }
}

fn setup(
    view: PlatformWebview,
    app: AppHandle,
    owner: isize,
    assets: Arc<HashSet<String>>,
    closing: Arc<AtomicBool>,
) -> windows_core::Result<()> {
    unsafe {
        let controller = view.controller();
        let core = controller.CoreWebView2()?;
        let environment = view.environment();
        let lifetime = environment.cast::<ICoreWebView2Environment5>()?;
        let mut browser_pid = 0;
        core.BrowserProcessId(&mut browser_pid)?;
        lifetime.add_BrowserProcessExited(
            &BrowserProcessExitedEventHandler::create(Box::new(move |_, args| {
                let mut exited_pid = 0;
                args.ok_or_else(fail)?.BrowserProcessId(&mut exited_pid)?;
                if browser_pid == exited_pid {
                    let ready = SESSION.with_borrow(|session| {
                        session
                            .as_ref()
                            .filter(|session| session.awaiting_browser_exit)
                            .and_then(|session| Some((session.app.clone(), session.close_code?)))
                    });
                    if let Some((exit, code)) = ready {
                        exit.exit(code);
                    }
                }
                Ok(())
            })),
            &mut 0,
        )?;
        let settings = core.Settings()?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetAreDevToolsEnabled(false)?;
        settings.SetAreDefaultContextMenusEnabled(false)?;
        settings.SetIsStatusBarEnabled(false)?;
        let credentials = settings.cast::<ICoreWebView2Settings4>()?;
        credentials.SetIsPasswordAutosaveEnabled(false)?;
        credentials.SetIsGeneralAutofillEnabled(false)?;

        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                args.ok_or_else(fail)?
                    .SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)
            })),
            &mut 0,
        )?;
        core.cast::<ICoreWebView2_27>()?.add_ScreenCaptureStarting(
            &ScreenCaptureStartingEventHandler::create(Box::new(|_, args| {
                args.ok_or_else(fail)?.SetCancel(true)
            })),
            &mut 0,
        )?;
        core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
            &DownloadStartingEventHandler::create(Box::new(|_, args| {
                args.ok_or_else(fail)?.SetCancel(true)
            })),
            &mut 0,
        )?;
        core.cast::<ICoreWebView2_5>()?
            .add_ClientCertificateRequested(
                &ClientCertificateRequestedEventHandler::create(Box::new(|_, args| {
                    args.ok_or_else(fail)?.SetCancel(true)
                })),
                &mut 0,
            )?;
        core.cast::<ICoreWebView2_10>()?
            .add_BasicAuthenticationRequested(
                &BasicAuthenticationRequestedEventHandler::create(Box::new(|_, args| {
                    args.ok_or_else(fail)?.SetCancel(true)
                })),
                &mut 0,
            )?;
        core.cast::<ICoreWebView2_18>()?
            .add_LaunchingExternalUriScheme(
                &LaunchingExternalUriSchemeEventHandler::create(Box::new(|_, args| {
                    args.ok_or_else(fail)?.SetCancel(true)
                })),
                &mut 0,
            )?;
        let filter = core.cast::<ICoreWebView2_22>()?;
        filter.AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        )?;
        let denial = environment.CreateWebResourceResponse(
            None,
            403,
            w!("Denied"),
            w!("Cache-Control: no-store\r\nContent-Length: 0\r\n"),
        )?;
        let schedule = app.clone();
        let on_error = denial.clone();
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |webview, args| {
                let args = args.ok_or_else(fail)?;
                if inspect_request(webview.clone(), args.clone(), &assets, &schedule, &on_error)
                    .is_err()
                {
                    let _ = args.SetResponse(&on_error);
                    if let Some(webview) = webview {
                        let _ = webview.Stop();
                    }
                    let _ = schedule.run_on_main_thread(|| close(1));
                }
                Ok(())
            })),
            &mut 0,
        )?;
        let finish = app.clone();
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |webview, args| {
                if !SESSION.with_borrow(|s| s.as_ref().is_some_and(|s| s.awaiting_blank)) {
                    return Ok(());
                }
                let mut success = windows_core::BOOL(0);
                args.ok_or_else(fail)?.IsSuccess(&mut success)?;
                let mut source = PWSTR::null();
                webview.ok_or_else(fail)?.Source(&mut source)?;
                let blank = take_pwstr(source) == "about:blank";
                if !success.as_bool() || !blank {
                    return Ok(());
                }
                SESSION.with_borrow_mut(|s| {
                    if let Some(session) = s.as_mut() {
                        session.awaiting_blank = false;
                        session.blank_committed = true;
                    }
                });
                let _ = finish.run_on_main_thread(stop_and_exit);
                Ok(())
            })),
            &mut 0,
        )?;
        SESSION.with_borrow_mut(|slot| {
            *slot = Some(Session {
                app,
                controller: Some(controller),
                core: Some(core.clone()),
                _environment: lifetime,
                denial,
                owner,
                queue: VecDeque::new(),
                active: None,
                grants: Grants::default(),
                canceled: closing,
                prompt_running: false,
                close_code: None,
                closing_requests: Vec::new(),
                awaiting_blank: false,
                blank_committed: false,
                awaiting_browser_exit: false,
            })
        });
        let entry = match option_env!("MDESK_ENTRY") {
            Some("docs/index.html") => "http://tauri.localhost/docs/index.html",
            _ => "http://tauri.localhost/index.html",
        };
        core.Navigate(&HSTRING::from(entry))
    }
}

fn request_header<'a>(headers: &'a HeaderMap, key: &str) -> Option<&'a str> {
    headers.get(key)?.to_str().ok()
}

struct PrivateProfile {
    path: PathBuf,
    owned: PathBuf,
}

impl Drop for PrivateProfile {
    fn drop(&mut self) {
        // The WebView2 process may still be releasing its profile file handles.
        for _ in 0..20 {
            if !self
                .path
                .canonicalize()
                .is_ok_and(|current| current == self.owned)
                || std::fs::remove_dir_all(&self.owned).is_ok()
            {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
}

fn private_profile() -> std::io::Result<PrivateProfile> {
    let root = std::env::temp_dir();
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(std::io::Error::other)?
        .as_nanos();
    let profile = root.join(format!("MDeskApp-webview-{}-{nonce}", std::process::id()));
    if !profile.is_absolute() {
        return Err(std::io::Error::other("temporary directory is not absolute"));
    }
    std::fs::create_dir(&profile)?;
    let owned = profile.canonicalize()?;
    let root = root.canonicalize()?;
    if owned.parent() != Some(root.as_path()) {
        return Err(std::io::Error::other("temporary profile ownership changed"));
    }
    Ok(PrivateProfile {
        path: profile,
        owned,
    })
}

fn main() {
    let Ok(profile) = private_profile() else {
        std::process::exit(1);
    };
    let data_directory = profile.path.clone();
    let application = tauri::Builder::default()
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let has_session = SESSION.with_borrow(Option::is_some);
                    if has_session {
                        api.prevent_close();
                        close(0);
                    }
                }
            }
        })
        .setup(move |app| {
            let assets: Arc<HashSet<String>> = Arc::new(
                app.asset_resolver()
                    .iter()
                    .map(|(name, _)| name.trim_start_matches('/').to_owned())
                    .collect(),
            );
            let embedded = assets.clone();
            let handle = app.handle().clone();
            let closing = Arc::new(AtomicBool::new(false));
            let navigation_closing = closing.clone();
            let window = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(Url::parse("about:blank")?),
            )
            .title("MDeskApp")
            .incognito(true)
            .data_directory(data_directory)
            .browser_extensions_enabled(false)
            .additional_browser_args(
                "--disable-background-networking --disable-features=msWebOOUI,msPdfOOUI",
            )
            .on_navigation(move |url| {
                if navigation_closing.load(Ordering::Relaxed) {
                    return url.as_str() == "about:blank";
                }
                is_live_url(url)
                    || matches!(url.scheme(), "blob" | "data")
                    || url.as_str() == "about:blank"
            })
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_web_resource_request(move |request, response| {
                let headers = request.headers();
                let status = if consent::service_worker(
                    request_header(headers, "Service-Worker"),
                    request_header(headers, "Sec-Fetch-Dest"),
                ) {
                    Some(StatusCode::FORBIDDEN)
                } else if consent::resolved_asset(request.uri().path(), &embedded).is_none() {
                    Some(StatusCode::NOT_FOUND)
                } else {
                    None
                };
                if let Some(status) = status {
                    *response.status_mut() = status;
                    response.headers_mut().clear();
                    *response.body_mut() = Cow::Borrowed(&[]);
                }
                response
                    .headers_mut()
                    .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            })
            .build()?;
            let owner = window.hwnd()?.0 as isize;
            window.with_webview(move |view| {
                if setup(view, handle.clone(), owner, assets, closing).is_err() {
                    handle.exit(1);
                }
            })?;
            Ok(())
        })
        .build(tauri::generate_context!());
    let code = application.map_or(1, |app| app.run_return(|_, _| {}));
    drop(SESSION.with_borrow_mut(Option::take));
    drop(profile);
    std::process::exit(code);
}

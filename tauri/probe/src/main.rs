use std::{
    cell::RefCell,
    collections::VecDeque,
    io::{self, BufRead},
    thread,
};

use tauri::{
    AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder,
    webview::{NewWindowResponse, PlatformWebview},
};
use webview2_com::{Microsoft::Web::WebView2::Win32::*, *};
use windows_core::{Error, HRESULT, HSTRING, Interface, PCWSTR, PWSTR, w};

const LOCAL: &str = "http://tauri.localhost/";
const A: u16 = 45381;
const B: u16 = 45382;

struct Pending {
    args: ICoreWebView2WebResourceRequestedEventArgs,
    deferral: ICoreWebView2Deferral,
    deny: ICoreWebView2WebResourceResponse,
    restore: Option<Option<ICoreWebView2WebResourceResponse>>,
    external_document: bool,
}
thread_local! {
    static PENDING: RefCell<VecDeque<Pending>> = const { RefCell::new(VecDeque::new()) };
}

fn bundled(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("tauri.localhost")
        && url.port_or_known_default() == Some(80)
        && url.username().is_empty()
        && url.password().is_none()
}

fn endpoint(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "ws" | "wss")
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
        && matches!(url.port(), Some(A | B))
        && url.username().is_empty()
        && url.password().is_none()
}

fn fail() -> Error {
    Error::from_hresult(HRESULT(0x80004005_u32 as i32))
}

fn header(headers: &ICoreWebView2HttpRequestHeaders, name: PCWSTR) -> Option<String> {
    let mut value = PWSTR::null();
    unsafe {
        headers.GetHeader(name, &mut value).ok()?;
        Some(take_pwstr(value))
    }
}

fn finish(allow: bool) -> windows_core::Result<()> {
    let pending = PENDING.with_borrow_mut(VecDeque::pop_front);
    let Some(mut pending) = pending else {
        println!("empty");
        return Ok(());
    };
    println!("{}", if allow { "allow" } else { "deny" });
    if allow && pending.external_document {
        pending.external_document = false;
        PENDING.with_borrow_mut(|queue| queue.push_front(pending));
        println!("held-file external");
        return Ok(());
    }
    unsafe {
        if allow {
            if let Some(restore) = &pending.restore {
                pending.args.SetResponse(restore.as_ref())?;
            }
        } else {
            pending.args.SetResponse(&pending.deny)?;
        }
        pending.deferral.Complete()?;
    }
    Ok(())
}

fn setup(
    view: PlatformWebview,
    app: AppHandle,
    url: Url,
    gate_files: bool,
    predeny: bool,
    bypass_worker: bool,
    block_worker: bool,
) -> windows_core::Result<()> {
    let mut version = PWSTR::null();
    let env = view.environment();
    unsafe {
        env.BrowserVersionString(&mut version)?;
        println!("runtime {}", take_pwstr(version));

        let core = view.controller().CoreWebView2()?;
        let settings = core.Settings()?;
        settings.SetAreHostObjectsAllowed(false)?;
        settings.SetIsWebMessageEnabled(false)?;
        settings.SetAreDefaultScriptDialogsEnabled(false)?;
        settings.SetAreDevToolsEnabled(false)?;

        core.add_PermissionRequested(
            &PermissionRequestedEventHandler::create(Box::new(|_, args| {
                args.ok_or_else(fail)?
                    .SetState(COREWEBVIEW2_PERMISSION_STATE_DENY)
            })),
            &mut 0,
        )?;
        core.add_DocumentTitleChanged(
            &DocumentTitleChangedEventHandler::create(Box::new(|core, _| {
                let mut title = PWSTR::null();
                core.ok_or_else(fail)?.DocumentTitle(&mut title)?;
                let title = take_pwstr(title);
                if !title.is_empty()
                    && title.len() < 70
                    && title.bytes().all(|c| c.is_ascii_alphabetic() || c == b' ')
                {
                    println!("title {title}");
                }
                Ok(())
            })),
            &mut 0,
        )?;

        let filter = core.cast::<ICoreWebView2_22>()?;
        filter.AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        )?;
        let denial = env.CreateWebResourceResponse(
            None,
            403,
            w!("Denied"),
            w!("Cache-Control: no-store\r\n"),
        )?;
        core.add_WebResourceRequested(
            &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                let args = args.ok_or_else(fail)?;
                let request = args.Request();
                let mut raw = PWSTR::null();
                let url = request
                    .as_ref()
                    .ok()
                    .filter(|request| request.Uri(&mut raw).is_ok())
                    .and_then(|_| Url::parse(&take_pwstr(raw)).ok());
                let local = url.as_ref().is_some_and(bundled);
                if !local && !url.as_ref().is_some_and(endpoint) {
                    return args.SetResponse(&denial);
                }
                let url = url.unwrap();
                let mut context = COREWEBVIEW2_WEB_RESOURCE_CONTEXT::default();
                let mut source = COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS::default();
                let mut method = PWSTR::null();
                if args.ResourceContext(&mut context).is_err()
                    || args
                        .cast::<ICoreWebView2WebResourceRequestedEventArgs2>()?
                        .RequestedSourceKind(&mut source)
                        .is_err()
                    || request?.Method(&mut method).is_err()
                {
                    return args.SetResponse(&denial);
                }
                let method = take_pwstr(method);
                let headers = match args.Request().and_then(|request| request.Headers()) {
                    Ok(headers) => headers,
                    Err(_) => return args.SetResponse(&denial),
                };
                if block_worker && !local {
                    if header(&headers, w!("Service-Worker")).as_deref() == Some("script")
                        || header(&headers, w!("Sec-Fetch-Dest")).as_deref()
                            == Some("serviceworker")
                    {
                        println!("service-worker script denied");
                        return args.SetResponse(&denial);
                    }
                }
                let document = context == COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT
                    || matches!(
                        header(&headers, w!("Sec-Fetch-Dest")).as_deref(),
                        Some("document" | "frame" | "iframe" | "object" | "embed")
                    );
                if local && !(gate_files && document) {
                    return Ok(());
                }
                let restore = if predeny {
                    let response = args.Response().ok();
                    args.SetResponse(&denial)?;
                    Some(response)
                } else {
                    None
                };
                let deferral = match args.GetDeferral() {
                    Ok(deferral) => deferral,
                    Err(_) => return args.SetResponse(&denial),
                };
                PENDING.with_borrow_mut(|queue| {
                    queue.push_back(Pending {
                        args,
                        deferral,
                        deny: denial.clone(),
                        restore,
                        external_document: gate_files && !local && document,
                    })
                });
                // These identifiers are derived only from the staged loopback probe fixtures.
                if local {
                    println!("held-file {}", url.path());
                } else {
                    println!(
                        "held {} {} {} {}",
                        url.port().unwrap(),
                        if method == "POST" {
                            "POST"
                        } else {
                            "other method"
                        },
                        context.0,
                        source.0,
                    );
                }
                Ok(())
            })),
            &mut 0,
        )?;
        let destination = HSTRING::from(url.as_str());
        if bypass_worker {
            let ready = core.clone();
            let abort = app.clone();
            core.CallDevToolsProtocolMethod(
                w!("Network.setBypassServiceWorker"),
                w!("{\"bypass\":true}"),
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |status, _| {
                    if status.is_err() || ready.Navigate(&destination).is_err() {
                        abort.exit(1);
                    }
                    println!("ready");
                    Ok(())
                })),
            )?;
        } else {
            println!("ready");
            core.Navigate(&destination)?;
        }
    }

    thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(|line| line.ok()) {
            if matches!(line.as_str(), "reload" | "next" | "back") && gate_files {
                let _ = app
                    .get_webview_window("probe")
                    .expect("probe window")
                    .with_webview(move |view| unsafe {
                        let core = view.controller().CoreWebView2().unwrap();
                        match line.as_str() {
                            "reload" => core.Reload().unwrap(),
                            "back" => core.GoBack().unwrap(),
                            _ => core
                                .Navigate(w!("http://tauri.localhost/file-next.html"))
                                .unwrap(),
                        }
                    });
                continue;
            }
            let allow = match line.as_str() {
                "allow" => true,
                "deny" => false,
                _ => break,
            };
            let running = app.clone();
            if app
                .run_on_main_thread(move || {
                    if finish(allow).is_err() {
                        eprintln!("completion failed");
                        running.exit(1);
                    }
                })
                .is_err()
            {
                break;
            }
        }
        let cleanup = app.clone();
        let _ = app.run_on_main_thread(move || {
            while PENDING.with_borrow(|queue| !queue.is_empty()) {
                if finish(false).is_err() {
                    cleanup.exit(1);
                    return;
                }
            }
            cleanup.exit(0);
        });
    });
    Ok(())
}

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args.next().expect("fixture path");
    let mode = args.next().unwrap_or_default();
    assert!(matches!(
        mode.as_str(),
        "" | "restricted" | "csp" | "file" | "file-default" | "file-worker" | "file-block-worker"
    ));
    let url = Url::parse(LOCAL).unwrap().join(&path).unwrap();
    assert!(bundled(&url));
    let mut flags = String::from(
        "--no-proxy-server --disable-background-networking --disable-features=msWebOOUI,msPdfOOUI",
    );
    if mode == "restricted" {
        flags.push_str(" --dns-prefetch-disable --force-webrtc-ip-handling-policy=disable_non_proxied_udp --disable-quic");
    }
    let csp = mode == "csp";
    let gate_files = matches!(
        mode.as_str(),
        "file" | "file-default" | "file-worker" | "file-block-worker"
    );
    let predeny = mode == "file-default";
    let bypass_worker = mode == "file-worker";
    let block_worker = mode == "file-block-worker";
    tauri::Builder::default()
        .setup(move |app| {
            let handle = app.handle().clone();
            let profile = std::env::current_dir()?.join("profile");
            let window = WebviewWindowBuilder::new(
                app,
                "probe",
                WebviewUrl::External(Url::parse("about:blank")?),
            )
            .visible(false)
            .focused(false)
            .incognito(true)
            .data_directory(profile)
            .browser_extensions_enabled(false)
            .additional_browser_args(&flags)
            .on_navigation(|url| {
                url.as_str() == "about:blank"
                    || bundled(url)
                    || (matches!(url.scheme(), "http" | "https") && endpoint(url))
            })
            .on_web_resource_request(move |request, response| {
                if block_worker
                    && (request
                        .headers()
                        .get("Service-Worker")
                        .is_some_and(|value| value == "script")
                        || request
                            .headers()
                            .get("Sec-Fetch-Dest")
                            .is_some_and(|value| value == "serviceworker"))
                {
                    *response.status_mut() = tauri::http::StatusCode::FORBIDDEN;
                    response.headers_mut().clear();
                    *response.body_mut() = std::borrow::Cow::Borrowed(&[]);
                    println!("service-worker script denied");
                }
                if gate_files {
                    response.headers_mut().insert(
                        tauri::http::header::CACHE_CONTROL,
                        tauri::http::HeaderValue::from_static("no-store"),
                    );
                }
                if csp {
                    response.headers_mut().insert(
                        tauri::http::header::CONTENT_SECURITY_POLICY,
                        tauri::http::HeaderValue::from_static("connect-src 'self' http: https:"),
                    );
                }
            })
            .on_new_window(|_, _| {
                println!("popup blocked");
                NewWindowResponse::Deny
            })
            .build()?;
            window.with_webview(move |view| {
                if let Err(error) = setup(
                    view,
                    handle.clone(),
                    url,
                    gate_files,
                    predeny,
                    bypass_worker,
                    block_worker,
                ) {
                    eprintln!("filter initialization failed: {error}");
                    handle.exit(1);
                }
            })?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("run WebView2 probe");
}

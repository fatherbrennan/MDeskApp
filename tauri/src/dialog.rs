use crate::consent::{Prompt, safe_text};
use std::sync::atomic::{AtomicBool, Ordering};
use windows_sys::{
    Win32::{
        Foundation::HWND,
        UI::{Controls::*, WindowsAndMessaging::*},
    },
    core::w,
};

// Common Controls nests the default Cancel button inside a layout container.
unsafe extern "system" fn label_deny(child: HWND, _: isize) -> i32 {
    unsafe {
        if matches!(
            GetWindowLongW(child, GWL_STYLE) & BS_TYPEMASK,
            BS_DEFPUSHBUTTON | BS_PUSHBUTTON
        ) && GetWindowTextLengthW(child) > 0
        {
            let mut label = [0u16; 6];
            if GetWindowTextW(child, label.as_mut_ptr(), 6) != 4
                || !label[..4].iter().copied().eq("Deny".encode_utf16())
            {
                SetWindowTextW(child, w!("Deny"));
            }
            return 0;
        }
    }
    1
}

// The callback only runs during TaskDialogIndirect, while the cancellation flag is borrowed.
unsafe extern "system" fn dialog_event(
    hwnd: HWND,
    msg: u32,
    _: usize,
    _: isize,
    data: isize,
) -> i32 {
    unsafe {
        if msg == TDN_CREATED as u32 || msg == TDN_TIMER as u32 {
            EnumChildWindows(hwnd, Some(label_deny), 0);
        }
        if msg == TDN_TIMER as u32 && (*(data as *const AtomicBool)).load(Ordering::Relaxed) {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }
    0
}

pub fn ask(input: Prompt, canceled: &AtomicBool) -> Option<i32> {
    let owner = input.owner as HWND;
    if canceled.load(Ordering::Relaxed) || unsafe { IsWindow(owner) } == 0 {
        return None;
    }
    let file = input.kind == "file";
    let (title, risk) = match input.kind {
        "file" => (
            w!("Allow this page to open?"),
            "or its scripts may connect to other sites and send or receive data without another prompt.",
        ),
        "script" => (
            w!("Allow an external script?"),
            "wants to load code from this site. The code could read or change what you enter on this page.",
        ),
        "upload" => (
            w!("Allow data to be sent?"),
            "wants to send data to this site. This could include private information or files.",
        ),
        "document" => (
            w!("Allow an external page?"),
            "wants to open this site. It could receive information you enter.",
        ),
        "image" | "style" | "font" => (
            w!("Allow an external request?"),
            "wants to load a resource from this site. The site could track this visit.",
        ),
        "request" => (
            w!("Allow an external request?"),
            "wants to contact this site. The site could receive information from this page.",
        ),
        _ => return None,
    };
    let page = safe_text(input.page.split(['?', '#']).next()?, 100);
    if page.is_empty() || (!file && input.origin.is_empty()) || input.origin.len() > 280 {
        return None;
    }
    let mut body = format!("{page} {risk}");
    if !input.origin.is_empty() {
        body.push_str(&format!("\n\n{}", input.origin));
    }
    if !file {
        body.push_str(&format!(
            "\n{} {}",
            input.method,
            safe_text(&input.path, 100)
        ));
    }
    let body: Vec<u16> = body.encode_utf16().chain([0]).collect();
    let buttons = [
        TASKDIALOG_BUTTON {
            nButtonID: 71,
            pszButtonText: if file {
                w!("Allow once\nOpen this page once. Ask again next time.")
            } else {
                w!("Allow once\nAllow this request once. Ask again next time.")
            },
        },
        TASKDIALOG_BUTTON {
            nButtonID: 72,
            pszButtonText: w!(
                "Remember this request\nAllow this URL, method and type until exit, even if the data sent changes."
            ),
        },
        TASKDIALOG_BUTTON {
            nButtonID: 73,
            pszButtonText: w!(
                "Remember this source\nAllow everything sent to or loaded from this site, including uploads, until exit."
            ),
        },
    ];
    let config = TASKDIALOGCONFIG {
        cbSize: size_of::<TASKDIALOGCONFIG>() as u32,
        hwndParent: owner,
        dwFlags: TDF_USE_COMMAND_LINKS_NO_ICON
            | TDF_CALLBACK_TIMER
            | TDF_POSITION_RELATIVE_TO_WINDOW,
        dwCommonButtons: TDCBF_CANCEL_BUTTON,
        nDefaultButton: IDCANCEL,
        pszWindowTitle: w!("MDeskApp"),
        pszMainInstruction: title,
        pszContent: body.as_ptr(),
        pszFooter: if file {
            w!("Applies to this load only.")
        } else {
            w!("Permissions expire when the app closes.")
        },
        cButtons: if file { 1 } else { 3 },
        pButtons: buttons.as_ptr(),
        pfCallback: Some(dialog_event),
        lpCallbackData: canceled as *const AtomicBool as isize,
        cxWidth: 285,
        ..Default::default()
    };
    let mut answer = IDCANCEL;
    let result = unsafe {
        TaskDialogIndirect(
            &config,
            &mut answer,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (result == 0 && !canceled.load(Ordering::Relaxed)).then_some(answer)
}

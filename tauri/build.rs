fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-env-changed=MDESK_ENTRY");
    println!("cargo:rerun-if-env-changed=MDESK_EXAMPLE");
    println!("cargo:rerun-if-env-changed=MDESK_SITE_HASH");
    let windows = tauri_build::WindowsAttributes::new().static_vc_runtime(true);
    tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
        .expect("prepare Tauri application");
}

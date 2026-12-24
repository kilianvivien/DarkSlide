// The Foundation activity token stays on the main thread. The webview
// combines overlapping jobs and sends only the first start and last stop.
#[cfg(target_os = "macos")]
fn update(active: bool) {
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
    use std::cell::RefCell;

    thread_local! {
        static END: RefCell<Option<Box<dyn FnOnce()>>> = const { RefCell::new(None) };
    }
    END.with_borrow_mut(|end| {
        if active {
            if end.is_none() {
                let info = NSProcessInfo::processInfo();
                let token = info.beginActivityWithOptions_reason(
                    NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                    &NSString::from_str("Exporting film scans"),
                );
                // SAFETY: this is the original token from this process info.
                // Taking the closure on stop ensures it is ended exactly once.
                *end = Some(Box::new(move || unsafe { info.endActivity(&token) }));
            }
        } else if let Some(finish) = end.take() {
            finish();
        }
    });
}

#[tauri::command]
pub fn set_export_activity(app: tauri::AppHandle, active: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    app.run_on_main_thread(move || update(active))
        .map_err(|error| error.to_string())?;
    #[cfg(not(target_os = "macos"))]
    let _ = (app, active);
    Ok(())
}

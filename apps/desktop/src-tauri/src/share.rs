//! iPhone: the system's share sheet, for a downloaded attachment.

use objc2::{rc::Retained, MainThreadMarker, MainThreadOnly};
use objc2_foundation::{NSArray, NSString, NSURL};
use objc2_ui_kit::{UIActivityViewController, UIApplication};
use std::path::Path;

/// Offer a file: Save to Files, open it in another app, AirDrop… Call it on the main thread.
pub fn file(path: &Path) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
    let items = NSArray::from_retained_slice(&[Retained::into_super(Retained::into_super(url))]);
    #[allow(deprecated)] // one window, no scenes
    let window = UIApplication::sharedApplication(mtm)
        .windows()
        .firstObject();
    let Some(root) = window.and_then(|w| w.rootViewController()) else {
        return;
    };
    unsafe {
        let sheet = UIActivityViewController::initWithActivityItems_applicationActivities(
            UIActivityViewController::alloc(mtm),
            &items,
            None,
        );
        // An iPad shows it as a bubble and needs to know where from.
        if let (Some(bubble), Some(view)) = (sheet.popoverPresentationController(), root.view()) {
            bubble.setSourceView(Some(&view));
            bubble.setSourceRect(view.bounds());
        }
        root.presentViewController_animated_completion(&sheet, true, None);
    }
}

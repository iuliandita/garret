//! Proof that the web view enforces the page policy, not only that it is sent.
//! WebKitGTK runs it as a display test, WebView2 inside the native PDF smoke.
use crate::{appdist_response, AssetRoot};
use tauri::{http::Response, utils::config::Csp};

/// Serve the probe the way the app serves its own page. The control drops the
/// policy, so a probe that could never have run anything fails there.
pub(crate) fn serve(assets: &AssetRoot, path: &str, policy: &Csp, control: bool) -> Response<Vec<u8>> {
    let mut response = appdist_response(assets, path, Some(policy));
    if control {
        response.headers_mut().remove("Content-Security-Policy");
    }
    response
}

pub(crate) fn assets(dir: &std::path::Path) -> std::io::Result<AssetRoot> {
    std::fs::write(dir.join("index.html"), include_str!("csp_probe/index.html"))?;
    std::fs::write(dir.join("probe.js"), include_str!("csp_probe/probe.js"))?;
    Ok(AssetRoot::Found(dir.to_path_buf()))
}

/// Judge the report a probe page leaves in its title.
pub(crate) fn verdict(title: &str, control: bool) -> Result<(), String> {
    let report: serde_json::Value = serde_json::from_str(title).map_err(|e| format!("{e}: {title}"))?;
    let has = |list: &str, item: &str| {
        report[list].as_array().is_some_and(|found| found.iter().any(|value| value == item))
    };
    for action in ["inline", "handler", "eval", "base"] {
        if has("ran", action) != control {
            return Err(format!("{action} was {}: {title}", if control { "not tried" } else { "allowed" }));
        }
    }
    for directive in ["img-src", "connect-src", "form-action", "base-uri"] {
        if has("blocked", directive) == control {
            return Err(format!("{directive} was {}: {title}", if control { "refused without a policy" } else { "not enforced" }));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_verdict_needs_every_refusal_and_a_working_control() {
        let enforced = r#"{"ran":[],"blocked":["base-uri","connect-src","form-action","img-src","script-src"]}"#;
        let open = r#"{"ran":["base","eval","handler","inline"],"blocked":[]}"#;
        assert_eq!(verdict(enforced, false), Ok(()));
        assert_eq!(verdict(open, true), Ok(()));
        assert!(verdict(open, false).is_err());
        assert!(verdict(enforced, true).is_err());
        assert!(verdict(r#"{"ran":["handler"],"blocked":["base-uri","connect-src","form-action","img-src"]}"#, false).is_err());
        assert!(verdict(r#"{"ran":[],"blocked":["base-uri","connect-src","form-action"]}"#, false).is_err());
        assert!(verdict("pending", false).is_err());
    }

    #[cfg(target_os = "linux")]
    #[test]
    #[ignore = "requires an isolated X display and a live WebKit process"]
    fn webkit_enforces_the_page_policy() {
        use gtk::prelude::*;
        use soup::{MessageHeaders, MessageHeadersType};
        use webkit2gtk::{
            gio, glib, SecurityManagerExt, URISchemeRequestExt, URISchemeResponse, URISchemeResponseExt,
            WebContextExt, WebViewExt,
        };
        gtk::init().unwrap();
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        for control in [true, false] {
            let policy: Csp = serde_json::from_value(config["app"]["security"]["csp"].clone()).unwrap();
            let dir = tempfile::tempdir().unwrap();
            let assets = assets(dir.path()).unwrap();
            let context = webkit2gtk::WebContext::new_ephemeral();
            context.security_manager().unwrap().register_uri_scheme_as_secure("appdist");
            context.register_uri_scheme("appdist", move |request| {
                let path = request.path().map(|path| path.to_string()).unwrap_or_default();
                let answer = serve(&assets, &path, &policy, control);
                let body = glib::Bytes::from(answer.body());
                let response = URISchemeResponse::new(&gio::MemoryInputStream::from_bytes(&body), body.len() as i64);
                response.set_status(answer.status().as_u16().into(), None);
                let headers = MessageHeaders::new(MessageHeadersType::Response);
                for (name, value) in answer.headers() {
                    headers.append(name.as_str(), value.to_str().unwrap());
                    if name == "content-type" {
                        response.set_content_type(value.to_str().unwrap());
                    }
                }
                response.set_http_headers(headers);
                request.finish_with_response(&response);
            });
            let view = webkit2gtk::WebView::with_context(&context);
            let window = gtk::Window::new(gtk::WindowType::Toplevel);
            window.add(&view);
            window.show_all();
            let report = std::rc::Rc::new(std::cell::RefCell::new(String::from("the probe never reported")));
            let seen = report.clone();
            view.connect_title_notify(move |view| {
                if let Some(title) = view.title().filter(|title| title.starts_with('{')) {
                    *seen.borrow_mut() = title.to_string();
                    gtk::main_quit();
                }
            });
            view.load_uri("appdist://localhost/index.html");
            let limit = glib::timeout_add_seconds_local_once(60, gtk::main_quit);
            gtk::main();
            if report.borrow().starts_with('{') {
                limit.remove();
            }
            assert_eq!(verdict(&report.borrow(), control), Ok(()), "control: {control}");
            unsafe { window.destroy() };
        }
    }
}

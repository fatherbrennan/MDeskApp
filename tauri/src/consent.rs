use std::collections::HashSet;

use percent_encoding::percent_decode_str;
use tauri::Url;

#[derive(Clone, Eq, Hash, PartialEq)]
pub struct RequestKey {
    url: Url,
    method: String,
    type_id: i32,
}

impl RequestKey {
    pub fn new(mut url: Url, method: String, type_id: i32) -> Self {
        url.set_fragment(None);
        Self {
            url,
            method,
            type_id,
        }
    }

    pub fn origin(&self) -> String {
        self.url.origin().ascii_serialization()
    }
}

#[derive(Default)]
pub struct Grants {
    requests: HashSet<RequestKey>,
    origins: HashSet<String>,
}

impl Grants {
    pub fn allows(&self, key: &RequestKey) -> bool {
        self.requests.contains(key) || self.origins.contains(&key.origin())
    }

    pub fn remember_request(&mut self, key: &RequestKey) {
        self.requests.insert(key.clone());
    }

    pub fn remember_origin(&mut self, key: &RequestKey) {
        self.origins.insert(key.origin());
    }
}

pub struct Prompt {
    pub owner: isize,
    pub page: String,
    pub origin: String,
    pub method: String,
    pub path: String,
    pub kind: &'static str,
}

pub fn bundled(url: &Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("tauri.localhost")
        && url.port_or_known_default() == Some(80)
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn asset_key(path: &str) -> Option<String> {
    let (relative, directory) = (path.strip_prefix('/')?, path.ends_with('/'));
    let mut segments = Vec::new();
    for encoded in relative.trim_end_matches('/').split('/') {
        if relative.is_empty() {
            break;
        }
        let segment = percent_decode_str(encoded).decode_utf8().ok()?;
        if segment.is_empty()
            || matches!(segment.as_ref(), "." | "..")
            || segment.contains(['/', '\\', ':'])
            || segment.chars().any(char::is_control)
        {
            return None;
        }
        segments.push(segment);
    }
    if directory {
        segments.push("index.html".into());
    }
    Some(segments.join("/"))
}

pub fn resolved_asset(path: &str, assets: &HashSet<String>) -> Option<String> {
    let lookup = asset_key(path)?;
    // Tauri resolves an exact file or .html alias before a directory index.
    if path.ends_with('/') && path != "/" && assets.contains(&lookup) {
        let directory = lookup.strip_suffix("/index.html")?;
        if assets.contains(directory) {
            return Some(directory.to_owned());
        }
        let alias = format!("{directory}.html");
        if assets.contains(&alias) {
            return Some(alias);
        }
    }
    assets.contains(&lookup).then_some(lookup)
}

pub fn safe_text(value: &str, limit: usize) -> String {
    let mut text: String = value
        .chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .take(limit + 1)
        .collect();
    if let Some((end, _)) = text.char_indices().nth(limit) {
        text.truncate(end);
        text.push('…');
    }
    text
}

pub fn page_name(url: &Url) -> String {
    let last = url
        .path()
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or("");
    let page = safe_text(&percent_decode_str(last).decode_utf8_lossy(), 140);
    if page.trim().is_empty() {
        "Current page".into()
    } else {
        page
    }
}

pub fn document(destination: &str) -> bool {
    matches!(
        destination,
        "document" | "frame" | "iframe" | "object" | "embed"
    )
}

pub fn service_worker(header: Option<&str>, destination: Option<&str>) -> bool {
    header == Some("script") || destination == Some("serviceworker")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_and_source_grants_have_separate_scopes() {
        let key = |url: &str, method: &str, kind| {
            RequestKey::new(Url::parse(url).unwrap(), method.to_owned(), kind)
        };
        let original = key("https://example.invalid:443/a?q=1#top", "GET", 7);
        let mut grants = Grants::default();
        assert!(!grants.allows(&original));
        grants.remember_request(&original);
        assert!(grants.allows(&key("https://EXAMPLE.invalid/a?q=1", "GET", 7)));
        assert!(!grants.allows(&key("https://example.invalid/a?q=2", "GET", 7)));
        assert!(!grants.allows(&key("https://example.invalid/a?q=1", "POST", 7)));
        assert!(!grants.allows(&key("https://example.invalid/a?q=1", "GET", 3)));

        grants.remember_origin(&original);
        assert!(grants.allows(&key("https://example.invalid/upload", "POST", 7)));
        for url in [
            "https://sub.example.invalid/a",
            "http://example.invalid/a",
            "https://example.invalid:444/a",
        ] {
            assert!(!grants.allows(&key(url, "GET", 7)));
        }
        assert!(!Grants::default().allows(&original));
    }

    #[test]
    fn asset_paths_cannot_alias_outside_the_snapshot() {
        assert_eq!(asset_key("/"), Some("index.html".into()));
        assert_eq!(asset_key("/nested/"), Some("nested/index.html".into()));
        assert_eq!(
            asset_key("/nested/a%20b.html"),
            Some("nested/a b.html".into())
        );
        for path in [
            "/%2e%2e/secret",
            "/nested%2fasset",
            "/nested%5casset",
            "/nul%00byte",
            "//nested",
        ] {
            assert_eq!(asset_key(path), None);
        }
        assert!(bundled(&Url::parse("http://tauri.localhost:80/a").unwrap()));
        for url in [
            "http://tauri.localhost.invalid/a",
            "http://127.0.0.1/a",
            "https://tauri.localhost/a",
            "http://tauri.localhost:443/a",
        ] {
            assert!(!bundled(&Url::parse(url).unwrap()));
        }
        let mut assets = HashSet::from(["index.html".to_owned(), "nested/index.html".to_owned()]);
        assert_eq!(
            resolved_asset("/nested/", &assets),
            Some("nested/index.html".into())
        );
        assert_eq!(resolved_asset("/missing/", &assets), None);
        assets.insert("nested.html".into());
        assert_eq!(
            resolved_asset("/nested/", &assets),
            Some("nested.html".into())
        );
        assert_eq!(
            resolved_asset("/nested/index.html", &assets),
            Some("nested/index.html".into())
        );
    }
}

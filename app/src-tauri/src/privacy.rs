//! How much of a session may be shown. Default: agent + activity only.
use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Vis { pub invisible: bool, pub generic: bool, pub show_project: bool, pub show_files: bool }

fn norm(p: &str) -> String {
    let s = p.replace('\\', "/");
    let s = s.trim_end_matches('/');
    if cfg!(windows) || (s.len() > 2 && s.as_bytes()[1] == b':') { s.to_lowercase() } else { s.to_string() }
}

pub fn project_name(cwd: &str) -> String {
    cwd.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or("").to_string()
}

/// `child` is `parent` or somewhere below it (case-insensitive on Windows, either slash).
pub fn is_inside(child: &str, parent: &str) -> bool {
    let (c, p) = (norm(child), norm(parent));
    !p.is_empty() && (c == p || c.starts_with(&(p + "/")))
}

/// The git repository root containing `cwd`, if any (looks for a `.git` dir or file upward).
pub fn git_root(cwd: &str) -> Option<String> {
    let mut dir = std::path::Path::new(cwd);
    loop {
        if dir.join(".git").exists() { return Some(dir.to_string_lossy().to_string()); }
        dir = dir.parent()?;
    }
}

/// Drop folders that sit inside another folder in the list (subfolders of one project).
pub fn collapse_nested(paths: Vec<String>) -> Vec<String> {
    let all = paths.clone();
    paths.into_iter()
        .filter(|p| !all.iter().any(|q| q != p && is_inside(p, q)))
        .collect()
}

fn matches(entry: &str, cwd: &str) -> bool {
    if entry.is_empty() || cwd.is_empty() { return false; }
    if entry.contains('/') || entry.contains('\\') {
        let (e, c) = (norm(entry), norm(cwd));
        return c == e || c.starts_with(&(e + "/"));
    }
    project_name(cwd).eq_ignore_ascii_case(entry)
}

fn list(privacy: &Value, key: &str) -> Vec<String> {
    privacy[key].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
}

pub fn visibility(cwd: &str, privacy: &Value) -> Vis {
    if list(privacy, "hiddenProjects").iter().any(|e| matches(e, cwd)) {
        let invisible = privacy["hiddenMode"] == "invisible";
        return Vis { invisible, generic: true, show_project: false, show_files: false };
    }
    let public = list(privacy, "publicProjects").iter().any(|e| matches(e, cwd));
    Vis {
        invisible: false,
        generic: false,
        show_project: public || privacy["showProjectName"].as_bool().unwrap_or(false),
        show_files: public || privacy["showFileNames"].as_bool().unwrap_or(false),
    }
}

/// "public" | "private" | "hidden" for the settings UI.
pub fn project_mode(cwd: &str, privacy: &Value) -> &'static str {
    if list(privacy, "hiddenProjects").iter().any(|e| matches(e, cwd)) { "hidden" }
    else if list(privacy, "publicProjects").iter().any(|e| matches(e, cwd)) { "public" }
    else { "private" }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn modes() {
        let p = json!({"publicProjects":["oss"],"hiddenProjects":["C:\\work"],"hiddenMode":"generic"});
        assert!(visibility("C:/code/oss", &p).show_project);
        assert!(visibility("C:\\work\\client", &p).generic);
        assert!(!visibility("C:/code/secret", &p).show_project);
        assert_eq!(project_name("C:\\code\\oss\\"), "oss");
    }

    #[test]
    fn subfolders_fold_into_their_project() {
        assert!(is_inside("C:\\Users\\me\\copresence\\app\\ui", "C:/Users/me/copresence"));
        assert!(!is_inside("C:/Users/me/copresence-old", "C:/Users/me/copresence"));
        let v = collapse_nested(vec![
            "C:\\Users\\me\\copresence\\app\\ui".into(), "C:\\Users\\me\\Tovi".into(),
            "C:\\Users\\me\\copresence\\app".into(), "C:\\Users\\me\\copresence".into(),
        ]);
        assert_eq!(v, vec!["C:\\Users\\me\\Tovi".to_string(), "C:\\Users\\me\\copresence".to_string()]);
    }
}

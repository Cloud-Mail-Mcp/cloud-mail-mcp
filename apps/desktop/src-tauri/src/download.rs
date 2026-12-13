//! Saving attachments in the Downloads folder.

use std::path::{Path, PathBuf};

/// A plain file name that is valid on macOS and Windows: no folders, no hidden files, none of
/// the characters or device names Windows reserves.
fn safe_name(raw: &str) -> String {
    let clean: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    // Windows drops trailing dots and spaces ("run.exe." would become "run.exe").
    let clean = clean
        .trim()
        .trim_start_matches('.')
        .trim_end_matches(['.', ' '])
        .trim_start();
    if clean.is_empty() {
        return "attachment".into();
    }
    let stem = clean
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let numbered = |p: &str| {
        stem.strip_prefix(p)
            .is_some_and(|d| d.len() == 1 && d != "0" && d.chars().all(|c| c.is_ascii_digit()))
    };
    if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") || numbered("COM") || numbered("LPT")
    {
        return format!("_{clean}");
    }
    clean.to_string()
}

/// Write `data` as `raw_name` in `dir`, under a new name when that one is taken.
pub fn save(dir: &Path, raw_name: &str, data: &[u8]) -> Result<PathBuf, String> {
    use std::io::Write;
    let name = safe_name(raw_name);
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{e}")),
        _ => (name.clone(), String::new()),
    };
    let mut path = dir.join(&name);
    let mut n = 1;
    let mut file = loop {
        match std::fs::File::create_new(&path) {
            Ok(f) => break f,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 10_000 => {
                n += 1;
                path = dir.join(format!("{stem} ({n}){ext}"));
            }
            Err(e) => return Err(format!("Couldn't save {name}: {e}")),
        }
    };
    file.write_all(data)
        .map_err(|e| format!("Couldn't save {name}: {e}"))?;
    drop(file);
    // Mark it as coming from the internet, as browsers do, so Windows warns before running a
    // program and Office opens documents in Protected View. (Fails on drives that aren't NTFS.)
    #[cfg(windows)]
    {
        let mut zone = path.clone().into_os_string();
        zone.push(":Zone.Identifier");
        let _ = std::fs::write(zone, "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        for (raw, want) in [
            ("invoice.pdf", "invoice.pdf"),
            ("../../etc/passwd", "_.._etc_passwd"),
            ("C:\\Windows\\x.dll", "C__Windows_x.dll"),
            ("what? \"new\" <1>|*.txt", "what_ _new_ _1___.txt"),
            (".hidden", "hidden"),
            ("setup.exe. . ", "setup.exe"),
            ("con.txt", "_con.txt"),
            ("LPT1", "_LPT1"),
            ("comics.txt", "comics.txt"),
            ("COM10.txt", "COM10.txt"),
            ("Übersicht – März.pdf", "Übersicht – März.pdf"),
            ("...", "attachment"),
            ("", "attachment"),
        ] {
            assert_eq!(safe_name(raw), want, "{raw:?}");
        }
    }

    #[test]
    fn never_overwrites() {
        let dir = std::env::temp_dir().join(format!("cmcp-download-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = save(&dir, "a.txt", b"one").unwrap();
        let b = save(&dir, "a.txt", b"two").unwrap();
        assert_eq!(b.file_name().unwrap(), "a (2).txt");
        assert_eq!(std::fs::read(a).unwrap(), b"one");
        assert_eq!(std::fs::read(&b).unwrap(), b"two");
        #[cfg(windows)]
        assert!(
            std::fs::read_to_string(format!("{}:Zone.Identifier", b.display()))
                .unwrap()
                .contains("ZoneId=3")
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}

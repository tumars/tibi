//! 壳层共用的文件系统工具：原子写与目录边界规范化检查。

use std::io::Write;
#[cfg(any(mobile, feature = "mobile-preview", test))]
use std::path::Component;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

/// 原子写文件：先在同目录以 `create_new` 建唯一临时文件，写完后 `rename` 覆盖目标，失败时清理临时文件。
/// `secret == true` 时在 Unix 上设 `0o600` 权限并 `sync_all()` 落盘。
pub(crate) fn write_atomic(path: &Path, bytes: &[u8], secret: bool) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let name = path
        .file_name()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid file path"))?
        .to_string_lossy();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{name}.tibi-tmp.{}.{seq}", std::process::id()));

    let write_res = (|| -> std::io::Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        if secret {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        if secret {
            f.sync_all()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
            }
        }
        Ok(())
    })();

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

/// 规范化 `path` 与 `dir`，仅当 `path` 真实位于 `dir` 内时返回规范化后的 `path`（防 `..` 与符号链接越界）。
#[cfg(any(not(any(mobile, feature = "mobile-preview")), test))]
pub(crate) fn canonicalize_within_dir(path: &Path, dir: &Path) -> Option<PathBuf> {
    let canon_dir = std::fs::canonicalize(dir).ok()?;
    let canon_path = std::fs::canonicalize(path).ok()?;
    canon_path.starts_with(&canon_dir).then_some(canon_path)
}

/// 为目录白名单前缀检查规范化路径：允许目标末级目录尚不存在，但严格拒绝 `..`，
/// 并将最近的已存在祖先目录规范化后再拼回剩余普通路径段，防止通过未创建路径或符号链接逃逸。
#[cfg(any(mobile, feature = "mobile-preview", test))]
pub(crate) fn canonicalize_for_prefix_check(path: &Path) -> Option<PathBuf> {
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    if let Ok(canon) = std::fs::canonicalize(path) {
        return Some(canon);
    }
    let mut tail = Vec::new();
    let mut cur = path;
    loop {
        match cur.file_name() {
            Some(name) => {
                tail.push(name.to_os_string());
                cur = cur.parent()?;
            }
            None => return None,
        }
        if let Ok(mut base) = std::fs::canonicalize(cur) {
            for seg in tail.into_iter().rev() {
                base.push(seg);
            }
            return Some(base);
        }
    }
}

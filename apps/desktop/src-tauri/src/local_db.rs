//! 手机上 Core 跑在 WebView 里（00 §3.13、R11、T28）：这里只给它一个 SQLite（rusqlite，自带 FTS5），不做业务。
//! 每个库一条连接、加锁串行，BEGIN / COMMIT 跨多次调用也在同一条连接上（Core 的事务靠这个）。
//! 库：app（app_data_dir/app.db，读写）、dict（随包资源 dict.db，只读，可能没有）。

use crate::{lock_or_recover, Allowed};
use rusqlite::{params_from_iter, types::Value as SqlV, Connection, OpenFlags};
use serde_json::{json, Map, Value};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};

/// app 与 dict 独立加锁，避免写事务阻塞只读词典查询
#[derive(Default)]
pub struct Dbs {
    app: Arc<Mutex<Option<Connection>>>,
    dict: Arc<Mutex<Option<Connection>>>,
}

impl Dbs {
    fn slot(&self, name: &str) -> Result<Arc<Mutex<Option<Connection>>>, String> {
        match name {
            "app" => Ok(self.app.clone()),
            "dict" => Ok(self.dict.clone()),
            _ => Err("unknown db".into()),
        }
    }
}

fn to_sql(v: &Value) -> SqlV {
    match v {
        Value::Null => SqlV::Null,
        Value::Bool(b) => SqlV::Integer(*b as i64),
        Value::Number(n) => n.as_i64().map(SqlV::Integer).unwrap_or_else(|| SqlV::Real(n.as_f64().unwrap_or(0.0))),
        Value::String(s) => SqlV::Text(s.clone()),
        Value::Array(a) => SqlV::Blob(a.iter().map(|x| x.as_u64().unwrap_or(0) as u8).collect()),
        Value::Object(_) => SqlV::Text(v.to_string()),
    }
}
fn to_json(v: rusqlite::types::ValueRef) -> Value {
    use rusqlite::types::ValueRef::*;
    match v {
        Null => Value::Null,
        Integer(i) => json!(i),
        Real(f) => json!(f),
        Text(t) => Value::String(String::from_utf8_lossy(t).into_owned()),
        Blob(b) => Value::Array(b.iter().map(|x| json!(x)).collect()),
    }
}

/// 打开（或确认已打开）一个库；返回实际路径。dict 不存在时返回 { path: null }
#[tauri::command]
pub async fn db_open(app: AppHandle, dbs: State<'_, Dbs>, name: String) -> Result<Value, String> {
    let slot = dbs.slot(&name)?;
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = lock_or_recover(&slot);
        let path = match name.as_str() {
            "app" => {
                let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
                std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
                dir.join("app.db")
            }
            "dict" => match dict_path(&app) {
                Some(p) => p,
                None => return Ok(json!({ "path": null })),
            },
            _ => return Err("unknown db".into()),
        };
        if guard.is_none() {
            let conn = if name == "dict" {
                Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            } else {
                Connection::open(&path)
            }
            .map_err(|e| e.to_string())?;
            conn.busy_timeout(std::time::Duration::from_secs(5)).map_err(|e| e.to_string())?;
            *guard = Some(conn);
        }
        Ok(json!({ "path": path.to_string_lossy() }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 随包的词典在哪：桌面 / iOS 是资源目录里的文件；Android 在 APK 的 assets 里，要先拷出来
fn dict_path(app: &AppHandle) -> Option<std::path::PathBuf> {
    let res = app.path().resolve("dict.db", tauri::path::BaseDirectory::Resource).ok()?;
    #[cfg(target_os = "android")]
    {
        android_dict::extract(app, &res)
    }
    #[cfg(not(target_os = "android"))]
    {
        // 空文件是让 tauri-build 编过的占位，按没有词典处理
        std::fs::metadata(&res).is_ok_and(|m| m.len() > 0).then_some(res)
    }
}

/// Android：资源路径是 asset://localhost/…，rusqlite 打不开。第一次用（或应用升级后）经 fs 插件读出来，
/// 拷到 app_data_dir/dict.db（先写临时文件再改名），旁边记一个版本号；插件中转用的缓存副本删掉，免得占两份空间。
#[cfg(target_os = "android")]
mod android_dict {
    use std::path::{Path, PathBuf};
    use tauri::{AppHandle, Manager};
    use tauri_plugin_fs::{FsExt, OpenOptions};

    pub fn extract(app: &AppHandle, res: &Path) -> Option<PathBuf> {
        let dir = app.path().app_data_dir().ok()?;
        std::fs::create_dir_all(&dir).ok()?;
        let dest = dir.join("dict.db");
        let mark = dir.join("dict.db.version");
        let ver = app.package_info().version.to_string();
        if dest.exists() && std::fs::read_to_string(&mark).ok().as_deref() == Some(ver.as_str()) {
            return Some(dest);
        }
        let mut opts = OpenOptions::new();
        opts.read(true);
        let mut src = match app.fs().open(res.to_path_buf(), opts) {
            Ok(f) => f,
            Err(e) => {
                log::warn!("词典资源打不开：{e}");
                return None;
            }
        };
        let tmp = dir.join("dict.db.tmp");
        let copied = std::fs::File::create(&tmp).and_then(|mut out| std::io::copy(&mut src, &mut out));
        if let Err(e) = copied {
            log::warn!("拷贝词典失败：{e}");
            let _ = std::fs::remove_file(&tmp);
            return None;
        }
        std::fs::rename(&tmp, &dest).ok()?;
        let _ = std::fs::write(&mark, ver);
        if let Ok(cache) = app.path().app_cache_dir() {
            let _ = std::fs::remove_file(cache.join("_assets").join("dict.db"));
        }
        Some(dest)
    }
}

async fn with_db<T: Send + 'static>(
    dbs: &State<'_, Dbs>,
    name: &str,
    f: impl FnOnce(&Connection) -> rusqlite::Result<T> + Send + 'static,
) -> Result<T, String> {
    let slot = dbs.slot(name)?;
    tauri::async_runtime::spawn_blocking(move || {
        let guard = lock_or_recover(&slot);
        let conn = guard.as_ref().ok_or("db not open")?;
        f(conn).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn db_exec(dbs: State<'_, Dbs>, name: String, sql: String) -> Result<(), String> {
    // 逐条执行并读完返回的行（PRAGMA journal_mode 之类会返回一行，execute_batch 会当成错误）
    with_db(&dbs, &name, move |c| {
        let mut batch = rusqlite::Batch::new(c, &sql);
        while let Some(mut st) = batch.next()? {
            let mut rows = st.raw_query();
            while rows.next()?.is_some() {}
        }
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn db_run(dbs: State<'_, Dbs>, name: String, sql: String, params: Option<Vec<Value>>) -> Result<Value, String> {
    let ps: Vec<SqlV> = params.unwrap_or_default().iter().map(to_sql).collect();
    with_db(&dbs, &name, move |c| {
        let mut st = c.prepare(&sql)?;
        if st.column_count() > 0 {
            // 有返回行的语句（如 PRAGMA journal_mode）：读完丢掉
            let mut rows = st.query(params_from_iter(ps.iter()))?;
            while rows.next()?.is_some() {}
            Ok(json!({ "changes": c.changes() }))
        } else {
            let n = st.execute(params_from_iter(ps.iter()))?;
            Ok(json!({ "changes": n }))
        }
    })
    .await
}

#[tauri::command]
pub async fn db_all(dbs: State<'_, Dbs>, name: String, sql: String, params: Option<Vec<Value>>) -> Result<Vec<Map<String, Value>>, String> {
    let ps: Vec<SqlV> = params.unwrap_or_default().iter().map(to_sql).collect();
    with_db(&dbs, &name, move |c| {
        let mut st = c.prepare(&sql)?;
        let cols: Vec<String> = st.column_names().into_iter().map(String::from).collect();
        let mut out = Vec::new();
        let mut rows = st.query(params_from_iter(ps.iter()))?;
        while let Some(r) = rows.next()? {
            let mut m = Map::new();
            for (i, k) in cols.iter().enumerate() {
                m.insert(k.clone(), to_json(r.get_ref(i)?));
            }
            out.push(m);
        }
        Ok(out)
    })
    .await
}

/// 手机上 Core 自己取 API Key（桌面上是 Core 进程经 stdio 向壳要，界面拿不到）
#[tauri::command]
pub async fn keyring_get(r#ref: String) -> Result<Value, String> {
    let secret = tauri::async_runtime::spawn_blocking(move || match crate::keys::get(&r#ref) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("读取密钥 {} 失败：{e}", r#ref);
            None
        }
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(json!({ "secret": secret }))
}

/// 存文档图片（EPUB 插图，Platform.saveAsset）：app_data_dir/assets/<key>/<name>，界面经 asset 协议读（范围 $APPDATA/assets/**）
#[tauri::command]
pub async fn asset_write(app: AppHandle, key: String, name: String, data: String) -> Result<Value, String> {
    if !valid_asset_key(&key) || !valid_asset_name(&name) {
        return Err("bad asset key or name".into());
    }
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?.join("assets");
    let rel = format!("{key}/{name}");
    tauri::async_runtime::spawn_blocking(move || {
        crate::sync_fs::write_under_root(&root, &rel, &data)?;
        Ok(json!({ "uri": format!("asset:{rel}") }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// assets/ 下的图片目录和最后改动时间（毫秒）：启动时 Core 清掉没有文档再用的（pruneAssets）
#[tauri::command]
pub async fn asset_list(app: AppHandle) -> Result<Value, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?.join("assets");
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&root) {
            for e in rd.flatten() {
                let key = e.file_name().to_string_lossy().into_owned();
                if !valid_asset_key(&key) { continue; }
                let Ok(meta) = e.metadata() else { continue };
                if !meta.is_dir() { continue; }
                let ms = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as u64).unwrap_or(0);
                out.push(json!({ "key": key, "modified_at": ms }));
            }
        }
        Ok(json!(out))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 删掉一本书的图片目录
#[tauri::command]
pub async fn asset_remove(app: AppHandle, key: String) -> Result<(), String> {
    if !valid_asset_key(&key) { return Err("bad key".into()); }
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("assets").join(&key);
    tauri::async_runtime::spawn_blocking(move || match std::fs::remove_dir_all(&dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    })
    .await
    .map_err(|e| e.to_string())?
}

fn valid_asset_key(key: &str) -> bool {
    !key.is_empty() && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn valid_asset_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
}

fn decode_file_uri(raw: &str) -> String {
    if let Ok(url) = tauri::Url::parse(raw) {
        if url.scheme() == "file" {
            if let Ok(p) = url.to_file_path() {
                return p.to_string_lossy().into_owned();
            }
        }
    }
    raw.strip_prefix("file://").unwrap_or(raw).to_string()
}

/// 读用户在系统文件选择里挑的文件（手机导入 EPUB / PDF / Word / 图片）：强制校验 Allowed 白名单
#[tauri::command]
pub async fn read_file(path: String, allowed: State<'_, Allowed>) -> Result<tauri::ipc::Response, String> {
    let decoded = decode_file_uri(&path);
    let ok = {
        let guard = lock_or_recover(&allowed.0);
        guard.contains(&path) || guard.contains(&decoded)
    };
    if !ok {
        return Err("permission_denied".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::read(&decoded)
            .map(tauri::ipc::Response::new)
            .map_err(|e| format!("读不了这个文件：{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

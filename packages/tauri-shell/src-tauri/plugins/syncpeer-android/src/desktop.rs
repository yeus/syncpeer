use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<SyncpeerAndroid<R>> {
  Ok(SyncpeerAndroid(app.clone()))
}

/// Access to the syncpeer-android APIs.
pub struct SyncpeerAndroid<R: Runtime>(AppHandle<R>);

impl<R: Runtime> SyncpeerAndroid<R> {
  pub fn enable_multicast_lock(&self) -> crate::Result<()> {
    Err(crate::Error::UnsupportedPlatform("enable_multicast_lock".into()))
  }

  pub fn open_with_chooser(
    &self,
    _path: &str,
    _mime_type: Option<&str>,
    _chooser_title: Option<&str>,
  ) -> crate::Result<()> {
    Err(crate::Error::UnsupportedPlatform("open_with_chooser".into()))
  }

  pub fn write_file_to_saf_tree(
    &self,
    _tree_uri: &str,
    _relative_path: &str,
    _bytes: &[u8],
    _mime_type: Option<&str>,
  ) -> crate::Result<()> {
    Err(crate::Error::UnsupportedPlatform("write_file_to_saf_tree".into()))
  }

  pub fn open_saf_path_with_chooser(
    &self,
    _tree_uri: &str,
    _relative_path: &str,
    _open_parent: bool,
  ) -> crate::Result<()> {
    Err(crate::Error::UnsupportedPlatform(
      "open_saf_path_with_chooser".into(),
    ))
  }

  pub fn saf_path_exists(&self, _tree_uri: &str, _relative_path: &str) -> crate::Result<bool> {
    Err(crate::Error::UnsupportedPlatform("saf_path_exists".into()))
  }

  pub fn read_saf_file(
    &self,
    _tree_uri: &str,
    _relative_path: &str,
  ) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("read_saf_file".into()))
  }

  pub fn delete_saf_path(&self, _tree_uri: &str, _relative_path: &str) -> crate::Result<bool> {
    Err(crate::Error::UnsupportedPlatform("delete_saf_path".into()))
  }

  pub fn pick_saf_directory(&self) -> crate::Result<String> {
    Err(crate::Error::UnsupportedPlatform("pick_saf_directory".into()))
  }

  pub fn register_native_folder(&self, _tree_uri: &str) -> crate::Result<String> {
    Err(crate::Error::UnsupportedPlatform("register_native_folder".into()))
  }

  pub fn has_all_files_access(&self) -> crate::Result<bool> {
    Ok(true)
  }

  pub fn request_all_files_access(&self) -> crate::Result<bool> {
    Ok(true)
  }

  pub fn register_native_direct_folder(&self, _path: &str) -> crate::Result<String> {
    Err(crate::Error::UnsupportedPlatform("register_native_direct_folder".into()))
  }

  pub fn list_directories(&self, _path: &str) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("list_directories".into()))
  }

  pub fn forget_native_folder(&self, _root_id: &str) -> crate::Result<()> {
    Err(crate::Error::UnsupportedPlatform("forget_native_folder".into()))
  }

  pub fn list_persisted_saf_tree_uris(&self) -> crate::Result<Vec<String>> {
    Err(crate::Error::UnsupportedPlatform(
      "list_persisted_saf_tree_uris".into(),
    ))
  }

  pub fn list_contacts(&self) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("list_contacts".into()))
  }

  pub fn upsert_contact(
    &self,
    _contact_id: Option<&str>,
    _display_name: &str,
    _note: Option<&str>,
    _phones: &[String],
    _emails: &[String],
  ) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("upsert_contact".into()))
  }

  pub fn delete_contact(&self, _contact_id: &str) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("delete_contact".into()))
  }

  pub fn list_calendar_events(
    &self,
    _start_ms: Option<i64>,
    _end_ms: Option<i64>,
  ) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("list_calendar_events".into()))
  }

  #[allow(clippy::too_many_arguments)]
  pub fn upsert_calendar_event(
    &self,
    _event_id: Option<&str>,
    _calendar_id: Option<&str>,
    _title: &str,
    _description: Option<&str>,
    _location: Option<&str>,
    _start_ms: i64,
    _end_ms: i64,
    _all_day: bool,
  ) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform(
      "upsert_calendar_event".into(),
    ))
  }

  pub fn delete_calendar_event(&self, _event_id: &str) -> crate::Result<serde_json::Value> {
    Err(crate::Error::UnsupportedPlatform("delete_calendar_event".into()))
  }
}

use serde::de::DeserializeOwned;
use serde_json::json;
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_syncpeer_android);

// initializes the Kotlin or Swift plugin classes
pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<SyncpeerAndroid<R>> {
  #[cfg(target_os = "android")]
  let handle = api.register_android_plugin("dev.syncpeer.plugin.android", "SyncpeerAndroidPlugin")?;
  #[cfg(target_os = "ios")]
  let handle = api.register_ios_plugin(init_plugin_syncpeer_android)?;
  Ok(SyncpeerAndroid(handle))
}

/// Access to the syncpeer-android APIs.
pub struct SyncpeerAndroid<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> SyncpeerAndroid<R> {
  pub fn document_command(&self, request: serde_json::Value) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("documentCommand", json!({ "request": request.to_string() })).map_err(Into::into)
  }
  pub fn session_command(&self, request: serde_json::Value) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("sessionCommand", json!({ "request": request.to_string() })).map_err(Into::into)
  }
  pub fn diagnostic_logs(&self, request: serde_json::Value) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("diagnosticLogs", json!({ "request": request.to_string() })).map_err(Into::into)
  }
  pub fn release_local_copy(&self, request: serde_json::Value) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("releaseLocalCopy", json!({ "request": request.to_string() })).map_err(Into::into)
  }
  pub fn vault_secret(&self, request: serde_json::Value) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("vaultSecret", request).map_err(Into::into)
  }
  pub fn android_readiness(&self) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("androidReadiness", json!({})).map_err(Into::into)
  }
  pub fn open_android_system_settings(&self, target: &str) -> crate::Result<()> {
    self.0.run_mobile_plugin::<serde_json::Value>("openAndroidSystemSettings", json!({ "target": target }))
      .map(|_| ()).map_err(Into::into)
  }
  pub fn reset_local_data(&self) -> crate::Result<()> {
    self.0.run_mobile_plugin::<serde_json::Value>("resetLocalData", json!({}))
      .map(|_| ()).map_err(Into::into)
  }
  pub fn biometric_status(&self, profile_id: &str) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("biometricStatus", json!({"profileId": profile_id})).map_err(Into::into)
  }
  pub fn biometric_set_enabled(&self, profile_id: &str, enabled: bool) -> crate::Result<serde_json::Value> {
    self.0.run_mobile_plugin("biometricSetEnabled", json!({"profileId": profile_id, "enabled": enabled})).map_err(Into::into)
  }
  pub fn biometric_authenticate(&self, profile_id: &str) -> crate::Result<bool> {
    let value: serde_json::Value = self.0.run_mobile_plugin("biometricAuthenticate", json!({"profileId": profile_id}))?;
    Ok(value.get("authenticated").and_then(serde_json::Value::as_bool).unwrap_or(false))
  }
  pub fn start_transfer_service(&self, label: &str) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>(
        "startTransferService",
        json!({"label": label}),
      )
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn stop_transfer_service(&self) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("stopTransferService", json!({}))
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn prepare_background_session(&self, request: &serde_json::Value) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>(
        "prepareBackgroundSession",
        json!({"request": request.to_string()}),
      )
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn start_background_session(&self, request: &serde_json::Value) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>(
        "startBackgroundSession",
        json!({"request": request.to_string()}),
      )
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn disarm_background_session(&self) -> crate::Result<()> {
    self.0.run_mobile_plugin::<serde_json::Value>("disarmBackgroundSession", json!({}))
      .map(|_| ()).map_err(Into::into)
  }

  pub fn stop_background_session(&self) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("stopBackgroundSession", json!({}))
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn update_transfer_notification(
    &self,
    title: &str,
    body: &str,
    progress: Option<u8>,
    ongoing: bool,
    cancellable: bool,
  ) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>(
        "updateTransferNotification",
        json!({
          "title": title,
          "body": body,
          "progress": progress,
          "ongoing": ongoing,
          "cancellable": cancellable,
        }),
      )
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn enable_multicast_lock(&self) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("enableMulticastLock", json!({}))
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn open_with_chooser(
    &self,
    path: &str,
    mime_type: Option<&str>,
    chooser_title: Option<&str>,
  ) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin(
        "openWithChooser",
        json!({
          "path": path,
          "mimeType": mime_type,
          "chooserTitle": chooser_title
        }),
      )
      .map_err(Into::into)
  }

  pub fn write_file_to_saf_tree(
    &self,
    tree_uri: &str,
    relative_path: &str,
    bytes: &[u8],
    mime_type: Option<&str>,
  ) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin(
        "writeFileToSafTree",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path,
          "bytes": bytes,
          "mimeType": mime_type
        }),
      )
      .map_err(Into::into)
  }

  pub fn write_file_to_saf_tree_from_path(
    &self,
    tree_uri: &str,
    relative_path: &str,
    source_path: &str,
    mime_type: Option<&str>,
  ) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin(
        "writeFileToSafTreeFromPath",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path,
          "sourcePath": source_path,
          "mimeType": mime_type
        }),
      )
      .map_err(Into::into)
  }

  pub fn share_file(
    &self,
    path: &str,
    mime_type: Option<&str>,
    chooser_title: Option<&str>,
  ) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>(
        "shareFile",
        json!({
          "path": path,
          "mimeType": mime_type,
          "chooserTitle": chooser_title
        }),
      )
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn open_saf_path_with_chooser(
    &self,
    tree_uri: &str,
    relative_path: &str,
    open_parent: bool,
  ) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin(
        "openSafPathWithChooser",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path,
          "openParent": open_parent
        }),
      )
      .map_err(Into::into)
  }

  pub fn saf_path_exists(&self, tree_uri: &str, relative_path: &str) -> crate::Result<bool> {
    self
      .0
      .run_mobile_plugin(
        "safPathExists",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path
        }),
      )
      .map_err(Into::into)
  }

  pub fn delete_saf_path(&self, tree_uri: &str, relative_path: &str) -> crate::Result<bool> {
    self
      .0
      .run_mobile_plugin(
        "deleteSafPath",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path
        }),
      )
      .map_err(Into::into)
  }

  pub fn read_saf_file(
    &self,
    tree_uri: &str,
    relative_path: &str,
  ) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin(
        "readSafFile",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path
        }),
      )
      .map_err(Into::into)
  }

  pub fn digest_saf_file(
    &self,
    tree_uri: &str,
    relative_path: &str,
  ) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin(
        "digestSafFile",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path
        }),
      )
      .map_err(Into::into)
  }

  pub fn digest_saf_ranges(
    &self,
    tree_uri: &str,
    relative_path: &str,
    ranges: &[(u64, u64)],
  ) -> crate::Result<serde_json::Value> {
    let ranges = ranges
      .iter()
      .map(|(offset, size)| json!({"offset": offset, "size": size}))
      .collect::<Vec<_>>();
    self
      .0
      .run_mobile_plugin(
        "digestSafRanges",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path,
          "ranges": ranges,
        }),
      )
      .map_err(Into::into)
  }

  pub fn copy_saf_ranges_to_path(
    &self,
    tree_uri: &str,
    relative_path: &str,
    target_path: &str,
    ranges: &[(u64, u64)],
  ) -> crate::Result<()> {
    let ranges = ranges
      .iter()
      .map(|(offset, size)| json!({"offset": offset, "size": size}))
      .collect::<Vec<_>>();
    self
      .0
      .run_mobile_plugin::<serde_json::Value>(
        "copySafRangesToPath",
        json!({
          "treeUri": tree_uri,
          "relativePath": relative_path,
          "targetPath": target_path,
          "ranges": ranges,
        }),
      )
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn pick_saf_directory(&self) -> crate::Result<String> {
    let value = self
      .0
      .run_mobile_plugin::<serde_json::Value>("pickSafDirectory", json!({}))?;
    value
      .get("treeUri")
      .and_then(|v| v.as_str())
      .map(|v| v.to_string())
      .ok_or_else(|| crate::Error::InvalidResponse("missing treeUri from pickSafDirectory".into()))
  }

  pub fn register_native_folder(&self, tree_uri: &str) -> crate::Result<String> {
    let value = self.0.run_mobile_plugin::<serde_json::Value>(
      "registerNativeFolder",
      json!({ "treeUri": tree_uri }),
    )?;
    value
      .as_str()
      .map(|v| v.to_string())
      .ok_or_else(|| crate::Error::InvalidResponse("missing root id from registerNativeFolder".into()))
  }

  pub fn has_all_files_access(&self) -> crate::Result<bool> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("hasAllFilesAccess", json!({}))
      .map(|value| value.as_bool().unwrap_or(false))
      .map_err(Into::into)
  }

  pub fn request_all_files_access(&self) -> crate::Result<bool> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("requestAllFilesAccess", json!({}))
      .map(|value| value.as_bool().unwrap_or(false))
      .map_err(Into::into)
  }

  pub fn register_native_direct_folder(&self, path: &str) -> crate::Result<String> {
    let value = self.0.run_mobile_plugin::<serde_json::Value>(
      "registerNativeDirectFolder",
      json!({ "path": path }),
    )?;
    value
      .as_str()
      .map(|v| v.to_string())
      .ok_or_else(|| crate::Error::InvalidResponse("missing root id from registerNativeDirectFolder".into()))
  }

  pub fn list_directories(&self, path: &str) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin("listDirectories", json!({ "path": path }))
      .map_err(Into::into)
  }

  pub fn forget_native_folder(&self, root_id: &str) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("forgetNativeFolder", json!({ "rootId": root_id }))
      .map(|_| ())
      .map_err(Into::into)
  }

  pub fn list_persisted_saf_tree_uris(&self) -> crate::Result<Vec<String>> {
    self
      .0
      .run_mobile_plugin("listPersistedSafTreeUris", json!({}))
      .map_err(Into::into)
  }

  pub fn list_contacts(&self) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin::<serde_json::Value>("listContacts", json!({}))
      .map_err(Into::into)
  }

  pub fn upsert_contact(
    &self,
    contact_id: Option<&str>,
    display_name: &str,
    note: Option<&str>,
    phones: &[String],
    emails: &[String],
  ) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin(
        "upsertContact",
        json!({
          "contactId": contact_id,
          "displayName": display_name,
          "note": note,
          "phones": phones,
          "emails": emails
        }),
      )
      .map_err(Into::into)
  }

  pub fn delete_contact(&self, contact_id: &str) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin("deleteContact", json!({ "contactId": contact_id }))
      .map_err(Into::into)
  }

  pub fn list_calendar_events(
    &self,
    start_ms: Option<i64>,
    end_ms: Option<i64>,
  ) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin(
        "listCalendarEvents",
        json!({
          "startMs": start_ms,
          "endMs": end_ms
        }),
      )
      .map_err(Into::into)
  }

  #[allow(clippy::too_many_arguments)]
  pub fn upsert_calendar_event(
    &self,
    event_id: Option<&str>,
    calendar_id: Option<&str>,
    title: &str,
    description: Option<&str>,
    location: Option<&str>,
    start_ms: i64,
    end_ms: i64,
    all_day: bool,
  ) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin(
        "upsertCalendarEvent",
        json!({
          "eventId": event_id,
          "calendarId": calendar_id,
          "title": title,
          "description": description,
          "location": location,
          "startMs": start_ms,
          "endMs": end_ms,
          "allDay": all_day
        }),
      )
      .map_err(Into::into)
  }

  pub fn delete_calendar_event(&self, event_id: &str) -> crate::Result<serde_json::Value> {
    self
      .0
      .run_mobile_plugin("deleteCalendarEvent", json!({ "eventId": event_id }))
      .map_err(Into::into)
  }
}

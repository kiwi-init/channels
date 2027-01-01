//! Images and files through the relay's blob store: the I/O of
//! packages/core/src/client/{blob-io,images,files}.ts. Each blob is sealed with its own
//! key (kiwi-proto `seal_blob`), stored under its id, and named in the message by
//! `{id, key, size}`; a file goes in 1 MB pieces.

use super::relay_api::{Refusal, RelayError, gone_for, tag_for_status, target};
use super::send::SendError;
use super::state::Session;
use kiwi_proto::b64::{from_base64, to_base64};
use kiwi_proto::wire::{FILE_PIECE_BYTES, MAX_FILE_BYTES, MAX_IMAGE_BYTES};
use serde_json::{Value, json};
use std::time::Duration;

const NO_BLOBS: &str = "this channel's relay doesn't hold images yet: it needs an update";
const NO_FILES: &str = "this channel's relay doesn't hold files yet: it needs an update";
const BLOB_MS: u64 = 60_000;

fn mb(n: usize) -> String {
    format!("{} MB", (n as f64 / (1024.0 * 1024.0)).round() as i64)
}

impl Session {
    /// relay.ts blob: GET (None when the relay has no such blob) or PUT `/blobs/<id>`,
    /// signed by this seat; a refusal is the member's (Gone when removed).
    pub(crate) async fn blob(
        &self,
        id: &str,
        put: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>, Refusal> {
        let a = &self.access;
        let path = kiwi_core::wire::speaking(&format!("/blobs/{id}"));
        let method = if put.is_some() { "PUT" } else { "GET" };
        let mut tries = 0;
        loop {
            let token = kiwi_proto::auth::sign_request(
                &a.id,
                &a.room,
                method,
                &path,
                "",
                crate::store::now_ms() as u64,
            )
            .ok_or_else(|| {
                Refusal::Unreachable(super::http::Unreachable {
                    origin: a.relay.clone(),
                    why: "couldn't sign the request".into(),
                    broken: false,
                })
            })?;
            let auth = format!("Bearer {token}");
            let mut headers = vec![("authorization", auth.as_str())];
            if put.is_some() {
                headers.push(("content-type", "application/octet-stream"));
            }
            let (url, _) = target(&a.relay, &a.room, &path, &[]);
            let res =
                super::http::request(&url, method, &headers, put, Duration::from_millis(BLOB_MS))
                    .await
                    .map_err(Refusal::Unreachable)?;
            if (200..300).contains(&res.status) {
                return Ok(Some(res.body));
            }
            if put.is_none() && res.status == 404 {
                return Ok(None);
            }
            let said: Option<Value> = serde_json::from_slice(&res.body).ok();
            let err = Refusal::Relay(RelayError {
                status: res.status,
                message: said
                    .as_ref()
                    .and_then(|j| j.get("error"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("the relay returned {}", res.status)),
                tag: tag_for_status(res.status).to_string(),
                tagged: false,
                retry_after: None,
            });
            if tries == 0 && err.expired() {
                tries += 1;
                continue;
            }
            return Err(gone_for(&a.room, &a.id, err));
        }
    }

    /// blob-io.ts storeSealed: seal `raw` with a fresh key and store it.
    async fn store_sealed(&self, raw: &[u8]) -> Result<(String, String), Refusal> {
        let sealed = kiwi_proto::crypto::seal_blob(raw);
        self.blob(&sealed.id, Some(&sealed.blob)).await?;
        Ok((sealed.id, sealed.key))
    }

    /// One blob named by `{id, key, size}`, opened; None when it's gone or doesn't open
    /// to that size (blob-io.ts fetchBlob + openSized).
    async fn fetch_sized(&self, r: &Value) -> Result<Option<Vec<u8>>, Refusal> {
        let (Some(id), Some(key), Some(size)) = (
            r.get("id").and_then(Value::as_str),
            r.get("key").and_then(Value::as_str),
            r.get("size").and_then(Value::as_u64),
        ) else {
            return Ok(None);
        };
        let Some(blob) = self.blob(id, None).await? else {
            return Ok(None);
        };
        Ok(kiwi_proto::crypto::open_blob(id, key, &blob).filter(|raw| raw.len() as u64 == size))
    }

    async fn relay_says(&self, what: &str) -> Result<bool, SendError> {
        let info = super::info::info(&self.access)
            .await
            .map_err(SendError::Refused)?;
        Ok(info.get(what) == Some(&json!(true)))
    }

    /// images.ts putImage: store an image (base64 `data`) and give the attachment that
    /// names it, `{name, mime, ref: {id, key, size}}`.
    pub async fn put_image(&self, name: &str, mime: &str, data: &str) -> Result<Value, SendError> {
        let raw = from_base64(data).unwrap_or_default();
        if raw.is_empty() {
            return Err(SendError::Rejected(format!("{name} is empty")));
        }
        if raw.len() > MAX_IMAGE_BYTES {
            return Err(SendError::Rejected(format!(
                "{name} is {} KB; an image is at most {} KB",
                raw.len().div_ceil(1024),
                MAX_IMAGE_BYTES / 1024
            )));
        }
        if !self.relay_says("blobs").await? {
            return Err(SendError::Rejected(NO_BLOBS.into()));
        }
        let (id, key) = self.store_sealed(&raw).await.map_err(SendError::Refused)?;
        Ok(
            json!({ "name": name, "mime": mime, "ref": { "id": id, "key": key, "size": raw.len() } }),
        )
    }

    /// images.ts stored: the images a message carries inline, stored and named by
    /// reference instead when the relay holds blobs and the owner's settings ask for
    /// `imageRefs`. Any that can't be stored stay inline.
    pub async fn stored_images(&mut self, imgs: Vec<Value>) -> Vec<Value> {
        if !imgs.iter().any(|i| i.get("data").is_some()) {
            return imgs;
        }
        let Ok(info) = super::info::info(&self.access).await else {
            return imgs;
        };
        if info.get("blobs") != Some(&json!(true)) {
            return imgs;
        }
        let settings = super::info::settings(&mut self.access, &info, &mut self.seen_marks).await;
        if settings.and_then(|s| s.get("imageRefs").cloned()) != Some(json!(true)) {
            return imgs;
        }
        let mut out = Vec::with_capacity(imgs.len());
        for img in imgs {
            let Some(raw) = img
                .get("data")
                .and_then(Value::as_str)
                .and_then(from_base64)
            else {
                out.push(img);
                continue;
            };
            match self.store_sealed(&raw).await {
                Ok((id, key)) => {
                    let mut named = img;
                    if let Some(named) = named.as_object_mut() {
                        named.remove("data");
                        named.insert(
                            "ref".into(),
                            json!({ "id": id, "key": key, "size": raw.len() }),
                        );
                    }
                    out.push(named);
                }
                Err(_) => out.push(img),
            }
        }
        out
    }

    /// images.ts image: an image's bytes as base64, inline or fetched by its ref; None
    /// when it can't be had.
    pub async fn image(&self, img: &Value) -> Result<Option<String>, Refusal> {
        if let Some(d) = img.get("data").and_then(Value::as_str) {
            return Ok(Some(d.to_string()));
        }
        let Some(r) = img.get("ref") else {
            return Ok(None);
        };
        Ok(self.fetch_sized(r).await?.map(|raw| to_base64(&raw)))
    }

    /// files.ts putFile: store a file in 1 MB pieces and give the attachment that names
    /// them, `{name, mime, size, pieces: [{id, key, size}]}`.
    pub async fn put_file(&self, name: &str, mime: &str, bytes: &[u8]) -> Result<Value, SendError> {
        if bytes.is_empty() {
            return Err(SendError::Rejected(format!("{name} is empty")));
        }
        if bytes.len() > MAX_FILE_BYTES {
            return Err(SendError::Rejected(format!(
                "{name} is {}; a file is at most {}",
                mb(bytes.len()),
                mb(MAX_FILE_BYTES)
            )));
        }
        if !self.relay_says("files").await? {
            return Err(SendError::Rejected(NO_FILES.into()));
        }
        let mut pieces = Vec::new();
        for chunk in bytes.chunks(FILE_PIECE_BYTES) {
            let (id, key) = self.store_sealed(chunk).await.map_err(SendError::Refused)?;
            pieces.push(json!({ "id": id, "key": key, "size": chunk.len() }));
        }
        let mime = if mime.is_empty() {
            "application/octet-stream"
        } else {
            mime
        };
        let attached = json!({ "name": name, "mime": mime, "size": bytes.len(), "pieces": pieces });
        if !kiwi_core::wire::file_attachment(&attached) {
            return Err(SendError::Rejected(format!(
                "{name} can't be attached: its name or type is too long"
            )));
        }
        Ok(attached)
    }

    /// files.ts file: a file's bytes, its pieces fetched and joined; None when any piece
    /// is gone or doesn't open.
    pub async fn file(&self, f: &Value) -> Result<Option<Vec<u8>>, Refusal> {
        let pieces = f
            .get("pieces")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::new();
        for p in &pieces {
            match self.fetch_sized(p).await? {
                Some(raw) => out.extend_from_slice(&raw),
                None => return Ok(None),
            }
        }
        Ok(Some(out))
    }
}

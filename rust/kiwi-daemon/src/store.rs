//! The daemon's store: one SQLite file in the kiwi home in place of today's JSON files
//! (config.json, agents/runners.json, kits.json, spawned.json, ...). Only the daemon
//! touches it; everything else asks the daemon.

/// What the store can fail with.
#[derive(Debug)]
pub struct StoreError(pub String);

/// The store's surface. A SQLite implementation lives in this crate; tests use an in-memory one.
pub trait Store: Send {
    fn get(&self, table: &str, key: &str) -> Result<Option<serde_json::Value>, StoreError>;
    fn put(&mut self, table: &str, key: &str, value: &serde_json::Value) -> Result<(), StoreError>;
    fn delete(&mut self, table: &str, key: &str) -> Result<(), StoreError>;
    fn list(&self, table: &str) -> Result<Vec<(String, serde_json::Value)>, StoreError>;
}

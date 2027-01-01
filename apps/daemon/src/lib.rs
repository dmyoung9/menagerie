//! Application ports and concrete adapters for the Rust daemon.

mod boundary;
pub mod daemon;
pub mod engine_catalog;
pub mod engine_evidence;
pub mod engine_install;
pub mod engine_manager;
pub mod engine_store;
pub mod hardware;
pub mod http;
pub mod lifecycle;
pub mod operations;
#[cfg(target_os = "linux")]
pub mod process_group;
mod python_engine;
pub mod registry;
pub mod runtime_probe;
#[cfg(target_os = "linux")]
pub mod runtime_supervisor;
pub mod service;
pub mod settings;
#[cfg(test)]
mod test_asset_server;

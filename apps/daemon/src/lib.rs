//! Application ports and concrete adapters for the Rust daemon.

pub mod lifecycle;
#[cfg(target_os = "linux")]
pub mod process_group;
#[cfg(target_os = "linux")]
pub mod runtime_supervisor;

mod boundary;
pub mod daemon;
pub mod engine_catalog;
pub mod engine_evidence;
pub mod engine_install;
pub mod engine_manager;
pub mod engine_store;
pub mod hardware;
pub mod http;
pub mod operations;
mod python_engine;
pub mod registry;
pub mod runtime_probe;
pub mod service;
pub mod settings;
#[cfg(test)]
mod test_asset_server;

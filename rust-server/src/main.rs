use std::time::Duration;

use tracing_subscriber::EnvFilter;
use typst_editor_server::config::Config;
use typst_editor_server::routes::import_latex;

fn main() {
    // An apply process (D-048): no tracing, no config, no runtime.
    if std::env::args().any(|a| a == "--collab-worker") {
        std::process::exit(typst_editor_server::ws::worker::run());
    }
    if std::env::args().any(|a| a == import_latex::ARG) {
        std::process::exit(import_latex::run());
    }
    if std::env::args().any(|a| a == "--healthcheck") {
        std::process::exit(if typst_editor_server::healthcheck() { 0 } else { 1 });
    }
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    // A log line that can't be written is dropped: reporting that on stderr panics when nobody reads stderr either.
    tracing_subscriber::fmt().with_env_filter(filter).without_time().with_ansi(false).log_internal_errors(false).init();

    let config = match Config::from_env() {
        Ok(config) => config,
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::exit(1);
        }
    };
    // D-108.4: leftovers of writes a previous process did not finish.
    typst_editor_server::storage::clear_write_tmp(&config.data_dir);
    let runtime = match tokio::runtime::Builder::new_multi_thread().enable_all().build() {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::exit(1);
        }
    };
    let result = runtime.block_on(typst_editor_server::run(config));
    runtime.shutdown_timeout(Duration::from_secs(5));
    if let Err(e) = result {
        tracing::error!("Server failed: {e}");
        std::process::exit(1);
    }
}

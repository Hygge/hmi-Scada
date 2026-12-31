mod host;
#[cfg(windows)]
mod install;
#[cfg(windows)]
mod windows_service;

use std::{env, path::PathBuf};
use tracing_subscriber::EnvFilter;

fn main() -> anyhow::Result<()> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    match args.as_slice() {
        #[cfg(windows)]
        [flag] if flag == "--install" => install::install(),
        #[cfg(windows)]
        [flag] if flag == "--uninstall" => install::uninstall(),
        #[cfg(windows)]
        [flag, path] if flag == "--service" => windows_service::dispatch(PathBuf::from(path)),
        [flag, path] if flag == "--config" => host::run(PathBuf::from(path), |_| Ok(()), async {
            let _ = tokio::signal::ctrl_c().await;
        }),
        [] => {
            let _ = dotenvy::dotenv();
            tracing_subscriber::fmt()
                .with_env_filter(EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                    EnvFilter::new("info,scada_server=debug,scada_driver=info")
                }))
                .init();
            tokio::runtime::Runtime::new()?
                .block_on(scada_server::serve(scada_server::ServerConfig::from_env()))
        }
        _ => anyhow::bail!(
            "usage: scada-server [--config <absolute server.json> | --service <absolute server.json>]"
        ),
    }
}

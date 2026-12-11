#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

use openmusic_server::{AppConfig, AppState, build_router};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = AppConfig::from_env()?;
    let listener = TcpListener::bind((config.host.as_str(), config.port)).await?;
    let app = build_router(AppState::new(config).await?);
    println!("OpenMusic listening on http://{}", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}

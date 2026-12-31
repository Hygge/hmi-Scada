pub mod history;
pub mod model;
pub mod numeric;
pub mod processing;
pub use numeric::{NumericConfig, Scale};
pub mod seed;

pub use model::*;

/** A scan is submitted together. Completion means the local store has accepted it. */
#[async_trait::async_trait]
pub trait HistorySink: Send + Sync {
    async fn submit(&self, points: Vec<TagPoint>);
}

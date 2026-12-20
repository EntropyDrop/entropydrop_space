//! In-process volumetric LOD worker. All geometry renders in Metal.
use crate::{
    distant_lod::DistantWorker, geometry::PackedFace, visibility::VisibilityBlock,
    world::WorldSource,
};
use anyhow::Result;
use crossbeam_channel::{Receiver, Sender, bounded};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Clone)]
pub struct View {
    pub camera: [f64; 3],
    pub height: u32,
    pub torus: bool,
    /// None reuses the previous edit snapshot. Some(empty) clears it.
    pub edits: Option<Vec<(crate::world::Cell, u32)>>,
}

#[derive(Deserialize)]
pub struct Tile {
    pub key: String,
    pub file: String,
    pub bounds: [f32; 4],
    pub faces: usize,
    pub format: u32,
    pub origin: [f32; 3],
    #[serde(skip)]
    pub data: Vec<PackedFace>,
    #[serde(skip)]
    pub visibility: Vec<VisibilityBlock>,
}

#[derive(Deserialize)]
pub struct Frame {
    pub torus: bool,
    #[serde(rename = "sourceLimitedZones")]
    pub source_limited_zones: usize,
    pub tiles: Vec<Tile>,
    pub zones: usize,
    pub ready: bool,
    #[serde(rename = "refinedZones")]
    pub refined_zones: usize,
    #[serde(rename = "cacheRestoredZones")]
    pub cache_restored_zones: usize,
    #[serde(rename = "sourceBytes")]
    pub source_bytes: usize,
    pub stats: serde_json::Value,
}

pub struct Distant {
    requests: Sender<View>,
    pub responses: Receiver<Result<Frame>>,
    pub busy: bool,
}

impl Distant {
    pub fn new(source: WorldSource) -> Self {
        let (tx, rx) = bounded::<View>(1);
        let (output, input) = bounded(1);
        let restore_coverage = std::env::var("SPACE_NATIVE_LEGACY_LOD").as_deref() != Ok("1");
        std::thread::Builder::new()
            .name("space-distant".into())
            .spawn(move || {
                let mut worker = DistantWorker::new(source, restore_coverage);
                while let Ok(view) = rx.recv() {
                    let result = worker.step(&view);
                    if output.send(result).is_err() {
                        break;
                    }
                }
            })
            .expect("Start distant worker");
        Self {
            requests: tx,
            responses: input,
            busy: false,
        }
    }
    pub fn request(&mut self, view: View) -> bool {
        if !self.busy && self.requests.try_send(view).is_ok() {
            self.busy = true;
            return true;
        }
        false
    }
}

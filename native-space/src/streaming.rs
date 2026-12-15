use crate::world::{Chunk, WorldSource};
use crate::worldgen::TerrainGenerator;
use anyhow::Result;
use crossbeam_channel::{Receiver, Sender, bounded};
use std::{collections::HashSet, thread};

type Key = (i32, i32);
#[derive(Default)]
pub struct NearDemand {
    view: Option<(i32, i32, i32)>,
    pub keys: Vec<Key>,
    pub complete: bool,
}
impl NearDemand {
    pub fn update(&mut self, cx: i32, cz: i32, radius: i32, reference: bool) {
        let view = (cx.rem_euclid(1024), cz.rem_euclid(128), radius);
        if !reference && self.view == Some(view) {
            return;
        }
        let mut keys = Vec::new();
        for dz in -radius..=radius {
            for dx in -radius..=radius {
                if dx * dx + dz * dz <= radius * radius {
                    keys.push((
                        dx * dx + dz * dz,
                        ((cx + dx).rem_euclid(1024), (cz + dz).rem_euclid(128)),
                    ));
                }
            }
        }
        keys.sort_by_key(|x| x.0);
        self.keys.clear();
        self.keys.extend(keys.into_iter().map(|x| x.1));
        self.view = Some(view);
        self.complete = false;
    }
}
pub struct Streaming {
    requests: Sender<Key>,
    pub responses: Receiver<(Key, Result<Chunk>)>,
    pub pending: HashSet<Key>,
}
impl Streaming {
    pub fn new(source: WorldSource) -> Self {
        let (tx, rx) = bounded::<Key>(32);
        let (output, input) = bounded(8);
        thread::Builder::new()
            .name("space-terrain".into())
            .spawn(move || {
                let generator =
                    TerrainGenerator::new(source.manifest.seed, source.manifest.generator);
                while let Ok(key) = rx.recv() {
                    let result = source.load_or_generate(&generator, key);
                    if output.send((key, result)).is_err() {
                        break;
                    }
                }
            })
            .expect("start terrain thread");
        Self {
            requests: tx,
            responses: input,
            pending: HashSet::new(),
        }
    }
    pub fn request(&mut self, key: Key) {
        if !self.pending.contains(&key) && self.requests.try_send(key).is_ok() {
            self.pending.insert(key);
        }
    }
}

use flate2::{Compression, write::GzEncoder};
use std::{io::Write, path::PathBuf, process::Command};

fn main() {
    let files = [
        "../proto/inventory.proto",
        "../proto/backpack.proto",
        "../proto/space_api.proto",
    ];
    for file in files {
        println!("cargo:rerun-if-changed={file}");
    }
    let mut config = prost_build::Config::new();
    config.type_attribute(".", "#[derive(serde::Serialize, serde::Deserialize)]");
    config
        .compile_protos(&files, &["../proto"])
        .expect("compile canonical Space protobufs (requires protoc)");

    for asset in [
        "tools/asc-compiler-bundle.ts",
        "../engine/src/scripting/EntityScriptSDK.generated.ts",
        "../engine/src/scripting/EntityScriptModule.ts",
        "../engine/src/scripting/AssemblyScriptCompilerDirect.ts",
    ] {
        println!("cargo:rerun-if-changed={asset}");
    }
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let bundle_raw = out_dir.join("asc_bundle.js");
    let esbuild = PathBuf::from("../node_modules/.bin/esbuild");
    let status = Command::new(&esbuild)
        .args([
            "tools/asc-compiler-bundle.ts",
            "--bundle",
            "--format=esm",
            "--platform=browser",
            "--conditions=browser",
            "--legal-comments=none",
            "--define:import.meta.url=\"file:///asc.js\"",
            "--external:fs",
            "--external:module",
            "--external:path",
            "--external:url",
            "--external:node:module",
        ])
        .arg(format!("--outfile={}", bundle_raw.display()))
        .status()
        .expect("run esbuild for offline AssemblyScript compiler bundle");
    assert!(status.success(), "esbuild asc-compiler-bundle failed");
    let raw_bytes = std::fs::read(&bundle_raw).expect("read esbuild output");
    let gz_path = out_dir.join("asc_bundle.js.gz");
    let gz_file = std::fs::File::create(&gz_path).expect("create asc_bundle.js.gz");
    let mut encoder = GzEncoder::new(gz_file, Compression::fast());
    encoder.write_all(&raw_bytes).expect("compress asc bundle");
    encoder.finish().expect("finish asc_bundle.js.gz");
    let _ = std::fs::remove_file(&bundle_raw);
}

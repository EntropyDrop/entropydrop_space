use sha2::{Digest, Sha256};
use space_native::worldgen::{TerrainGenerator, world_spec};

struct GoldenChunk {
    world: &'static str,
    cx: i32,
    cz: i32,
    non_empty: usize,
    details_len: usize,
    cells_sha: &'static str,
    det_sha: &'static str,
}

const GOLDEN: &[GoldenChunk] = &[
    GoldenChunk {
        world: "tutorial",
        cx: 511,
        cz: 35,
        non_empty: 4352,
        details_len: 0,
        cells_sha: "b27dfc9c5a19e1fa9c59007e8ffbf20f4d43e64a5f6fb7a3fd99d60c793742af",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "tutorial",
        cx: 0,
        cz: 0,
        non_empty: 4352,
        details_len: 0,
        cells_sha: "b27dfc9c5a19e1fa9c59007e8ffbf20f4d43e64a5f6fb7a3fd99d60c793742af",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "tutorial",
        cx: 1023,
        cz: 127,
        non_empty: 4352,
        details_len: 0,
        cells_sha: "b27dfc9c5a19e1fa9c59007e8ffbf20f4d43e64a5f6fb7a3fd99d60c793742af",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 512,
        cz: 64,
        non_empty: 4426,
        details_len: 0,
        cells_sha: "d6d9eb7d2d6c92673a501b8a84a74bea4f68c2d96dfb1a67c01e45cf97e1381c",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 511,
        cz: 63,
        non_empty: 4288,
        details_len: 0,
        cells_sha: "267e1a8ef2419e4cc7b8055ad86c1575bb8a880adec60867c5500f1e64cb4448",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 514,
        cz: 65,
        non_empty: 4848,
        details_len: 0,
        cells_sha: "1a5a66ce7014c31eeb2c11272c0a2821ac8a33c6b912c5e320d70a46299e9d84",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 0,
        cz: 0,
        non_empty: 4296,
        details_len: 0,
        cells_sha: "e71cd03e92648455c53097f55966743b22e9c8ee6d9767f4cb95b343d13f3257",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 1023,
        cz: 127,
        non_empty: 4295,
        details_len: 0,
        cells_sha: "a93613c1f52ac9480f039e0354cc8f8a86c7ef9bcab91225ed5d8f07ac9579f2",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 0,
        cz: 64,
        non_empty: 3653,
        details_len: 0,
        cells_sha: "5a647787f10f4a5e86758e7bd2eadc96f7ea526d59b33c94c031758211253889",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 1023,
        cz: 64,
        non_empty: 3876,
        details_len: 0,
        cells_sha: "4dd0ca890485d04db7130639a0ffda04fb81c61edf76a519dcddb13c676d9f1c",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 512,
        cz: 0,
        non_empty: 4129,
        details_len: 0,
        cells_sha: "1c2f0f6e8ff8cc9fcdedb06592f6a86268deb17eefa37e6a2d88aefe1327b8e8",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "nature",
        cx: 512,
        cz: 127,
        non_empty: 4658,
        details_len: 0,
        cells_sha: "1fbc50d4282c70042726503a733d4cfa1ec1775b0c4653ddb44a5cb0e064ee0e",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 512,
        cz: 64,
        non_empty: 22762,
        details_len: 5544,
        cells_sha: "2d7c942a4dea60e49235133ff4b76e271944cfa2fd0e8940f0ae06d4479edb1a",
        det_sha: "60a4e05f05ed8d1e2a2567dec1e4eebb0d12af380039aebd7c1677af80f600db",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 513,
        cz: 64,
        non_empty: 2627,
        details_len: 2592,
        cells_sha: "faa66c106307765a2761095a17058272365b1db267139a351f506dc44c6064ea",
        det_sha: "e1352db5157c20a78b9794893ec10d5085471616b65d84053ffe9ef51954a053",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 511,
        cz: 64,
        non_empty: 7237,
        details_len: 6104,
        cells_sha: "61322e2683edd31f86f2810db8aea216b23d05fc4106d1bb9211f874a04ba8d7",
        det_sha: "38c272c7d8676d62e449a9873211936f91c12071f5ec7d4827f11db7156c7136",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 512,
        cz: 65,
        non_empty: 26592,
        details_len: 2184,
        cells_sha: "c67ae4df6112f25ed41024bce83d804dd7df3bb19c14e44f0eda19af291db17a",
        det_sha: "7d96b31201ab3bdef0063992439b642a25b6395e067fa3b6c4feef41ad7edac2",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 510,
        cz: 62,
        non_empty: 1008,
        details_len: 0,
        cells_sha: "12c047445c05828c7a760cb682e7cfec921bd16571304177348ddf52bfac7675",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 515,
        cz: 67,
        non_empty: 12080,
        details_len: 2208,
        cells_sha: "fe4e9a5ac27d3d63423dbab756d7384c2313630af703d8c33fcf349d9b6b2b70",
        det_sha: "f2bd524e89542e620046c10654429ddc255f28fb26a2d0804918a21a96c28ab9",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 518,
        cz: 60,
        non_empty: 6352,
        details_len: 2124,
        cells_sha: "9970a9b4fe4f789b90c16f6e9c296847a09fb22a04570e02087bbdfa3dd8fcb7",
        det_sha: "0bba756cc0bc614f2b2ad4d1b5e7c42a5e3e15113a6c5e361a604f773135bd4d",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 505,
        cz: 70,
        non_empty: 25600,
        details_len: 0,
        cells_sha: "a7dcb32b7acf868959f8afd078198dcb0accc311ac47dc3efc82e766d326bcf7",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 0,
        cz: 0,
        non_empty: 2968,
        details_len: 1264,
        cells_sha: "48dc7e77096807746525f47feb256aa5e72b2040c022f98f51ee70cce5321536",
        det_sha: "0187d1092558851a69c0de8b07716d9a801884ef6737726853a2a5d2f8b7f8bd",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 1023,
        cz: 127,
        non_empty: 18528,
        details_len: 5024,
        cells_sha: "690952fffead00595da3dea95dec15baa26d18ffc64f6452525f3e1729728979",
        det_sha: "de4ab574dd96389ab6bf662d737ca2a2dfba5637f57f006ef84c7f6c2accda38",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 0,
        cz: 64,
        non_empty: 564,
        details_len: 0,
        cells_sha: "c7f33e2232524404c90b740edd6e82561f3124943a0264cb25869055329f3f97",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 1023,
        cz: 64,
        non_empty: 2549,
        details_len: 1304,
        cells_sha: "f60f595eeca77e35e4e11ac93a7080d6eb60622159c65945278f1151d7ad715f",
        det_sha: "75dcd26a88f94cb26e4268ac3eb678b76fbe3c6f58b0e5be573ea376061fc415",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 512,
        cz: 0,
        non_empty: 9761,
        details_len: 5440,
        cells_sha: "375a85e9b5548f31e99f338ab0db0510dd20e9868716fe7431c05da6432f35ce",
        det_sha: "f8a80203a2e04a3a03b6bb8306d9c058625367a086d365405cbf05eb8fc64b4f",
    },
    GoldenChunk {
        world: "copper-metropolis",
        cx: 512,
        cz: 127,
        non_empty: 872,
        details_len: 160,
        cells_sha: "05999a2365c7829af8177b87e9399576fcd1917fc3414ca4c1aac63db57a9f23",
        det_sha: "e59d82aaf17ba5cdaf355f1c55db4b3ffd9a67037355985a65315d0aa9275dc8",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 512,
        cz: 64,
        non_empty: 16760,
        details_len: 3944,
        cells_sha: "8c037cfeb2fd6d8608f864a0ac56b8a4e5bb3605f249002f90cb225b38553a8d",
        det_sha: "05efc3e8de31675657b20c88fc6ce701e9c6145d455843fede4d91e9e5e5cc07",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 511,
        cz: 64,
        non_empty: 19120,
        details_len: 5772,
        cells_sha: "204278587393e8a0ddd81a4d11e61e122bd8c686f25707fec03977c6fc6eccb8",
        det_sha: "c15db87b546163753c0f0f97b0f768c23ad5b6d80634deb5f6f43eec20bf19c7",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 513,
        cz: 64,
        non_empty: 9011,
        details_len: 842,
        cells_sha: "7a3932963d03badf193261cb297274e0e37d063755e5f886666728ef46a33aee",
        det_sha: "3eef29ed22f6b5027f7054efe0073e8337d88e741edc7577f6c26641436cc5c2",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 512,
        cz: 63,
        non_empty: 16619,
        details_len: 3505,
        cells_sha: "3b3b62ecf8dbd646bd1c604ab5a6d13087bdf24745ab2aec90a54cb40cc043a0",
        det_sha: "8c75cc396cc5f908db93343d0a82b55c8278d633bc84c397b61db955f52019b1",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 512,
        cz: 65,
        non_empty: 8175,
        details_len: 968,
        cells_sha: "8ac2ad4eb8379fbbaba3e02157f4be747d36e87175fb3111ec1efbd0d05ab4a5",
        det_sha: "023339c2a893920c8e6de1a890c418377710c0b91284ed2c08b03596294d7094",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 510,
        cz: 63,
        non_empty: 9921,
        details_len: 1908,
        cells_sha: "65acedd41178d2d1a7f889ce884d1b2e1a5e85297a46a37c49324f6e8db1ea8a",
        det_sha: "16a42c552a4445bf44df20eee03c78b77ea3771bc85cf3624cda032747b3328a",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 514,
        cz: 66,
        non_empty: 0,
        details_len: 0,
        cells_sha: "8a39d2abd3999ab73c34db2476849cddf303ce389b35826850f9a700589b4a90",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 516,
        cz: 64,
        non_empty: 0,
        details_len: 0,
        cells_sha: "8a39d2abd3999ab73c34db2476849cddf303ce389b35826850f9a700589b4a90",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 508,
        cz: 61,
        non_empty: 1413,
        details_len: 641,
        cells_sha: "409ec99824a4caa4a1f100ccde49510153c6e904c9479f66b1b6691e2890c487",
        det_sha: "edb9cf1506829f6a856d0a84c4fddb32af8d83965598936059df4ef8691f17bb",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 520,
        cz: 68,
        non_empty: 0,
        details_len: 0,
        cells_sha: "8a39d2abd3999ab73c34db2476849cddf303ce389b35826850f9a700589b4a90",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 0,
        cz: 0,
        non_empty: 8291,
        details_len: 160,
        cells_sha: "9a7bd5b98d2f93bdf5563611fe8060d654ab017b614ab5e756b61202f0fd9e87",
        det_sha: "5468237d0014dd08ab6c421d7042602f969d3a01871ed367855990c9af483636",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 1023,
        cz: 127,
        non_empty: 8292,
        details_len: 1881,
        cells_sha: "e1c2c29a03e8c8ec32b4417b8346be4841432caff96d468ef9ad12568de3ca2a",
        det_sha: "7c52a4ca61e88263fb37383cc9a27237d11d4fc4949d2b1cd6be40e4556d681d",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 0,
        cz: 64,
        non_empty: 0,
        details_len: 0,
        cells_sha: "8a39d2abd3999ab73c34db2476849cddf303ce389b35826850f9a700589b4a90",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 1023,
        cz: 64,
        non_empty: 3113,
        details_len: 306,
        cells_sha: "04cf49488b279cdbdf2711b3e99eb0c7ada1af61453fb94aef93ba525d1835b0",
        det_sha: "c28f4f6bd68efb4a26efc90567bf0cb55c2329a4de9cf3094e423586c3657a52",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 512,
        cz: 0,
        non_empty: 48,
        details_len: 404,
        cells_sha: "5487d28d6c8d1b7508896925944a7043e3e864bd971dca0ef64b80eae40db8bb",
        det_sha: "9041ac92169010a8d5dbbd99a27afbf284497742624d6528010ac4fdc7fd0933",
    },
    GoldenChunk {
        world: "aether-archipelago",
        cx: 512,
        cz: 127,
        non_empty: 0,
        details_len: 0,
        cells_sha: "8a39d2abd3999ab73c34db2476849cddf303ce389b35826850f9a700589b4a90",
        det_sha: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
];

fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut s = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(s, "{b:02x}");
    }
    s
}

#[test]
fn all_four_worlds_match_typescript_golden_chunks_byte_for_byte() {
    for row in GOLDEN {
        let spec = world_spec(row.world).unwrap();
        let generator = TerrainGenerator::from_spec(spec);
        let out = generator.generate_chunk_full(row.cx, row.cz, true).unwrap();
        let non_empty = out.chunk.cells.iter().filter(|&&c| c != 0).count();
        let mut cell_bytes = Vec::with_capacity(out.chunk.cells.len() * 4);
        for &c in &out.chunk.cells {
            cell_bytes.extend_from_slice(&c.to_le_bytes());
        }
        let mut det_bytes = Vec::with_capacity(out.details.len() * 16);
        for d in &out.details {
            for w in d {
                det_bytes.extend_from_slice(&w.to_le_bytes());
            }
        }
        let cells_sha = hex_sha256(&cell_bytes);
        let det_sha = hex_sha256(&det_bytes);
        assert_eq!(
            (
                non_empty,
                out.details.len(),
                cells_sha.as_str(),
                det_sha.as_str()
            ),
            (row.non_empty, row.details_len, row.cells_sha, row.det_sha),
            "Parity mismatch for {} ({}, {})",
            row.world,
            row.cx,
            row.cz
        );
    }
}

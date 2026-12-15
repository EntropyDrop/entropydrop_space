const GRAD3: [[i8; 3]; 12] = [
    [1, 1, 0],
    [-1, 1, 0],
    [1, -1, 0],
    [-1, -1, 0],
    [1, 0, 1],
    [-1, 0, 1],
    [1, 0, -1],
    [-1, 0, -1],
    [0, 1, 1],
    [0, -1, 1],
    [0, 1, -1],
    [0, -1, -1],
];

pub fn build_nature_permutation(seed: i64) -> [u8; 512] {
    let mut state = seed;
    let mut random = || -> f64 {
        state = (state * 9301 + 49297).rem_euclid(233_280);
        state as f64 / 233_280.0
    };
    let mut p = [0_u8; 512];
    for (i, slot) in p[..256].iter_mut().enumerate() {
        *slot = i as u8;
    }
    for i in 0..255 {
        let r = i + (random() * (256 - i) as f64) as usize;
        p.swap(i, r);
    }
    p.copy_within(0..256, 256);
    p
}

#[inline]
fn corner(p: &[u8; 512], x: f64, y: f64, z: f64, i: usize, j: usize, k: usize) -> f64 {
    let mut t = 0.6 - x * x - y * y - z * z;
    if t < 0.0 {
        return 0.0;
    }
    let idx = (p[i + p[j + p[k] as usize] as usize] % 12) as usize;
    let g = GRAD3[idx];
    t *= t;
    t * t * (f64::from(g[0]) * x + f64::from(g[1]) * y + f64::from(g[2]) * z)
}

pub fn noise3d(p: &[u8; 512], x: f64, y: f64, z: f64) -> f64 {
    let s = (x + y + z) * (1.0 / 3.0);
    let i = (x + s).floor() as i32;
    let j = (y + s).floor() as i32;
    let k = (z + s).floor() as i32;
    let t = f64::from(i + j + k) * (1.0 / 6.0);
    let x0 = x - (f64::from(i) - t);
    let y0 = y - (f64::from(j) - t);
    let z0 = z - (f64::from(k) - t);
    let (i1, j1, k1, i2, j2, k2) = if x0 >= y0 {
        if y0 >= z0 {
            (1, 0, 0, 1, 1, 0)
        } else if x0 >= z0 {
            (1, 0, 0, 1, 0, 1)
        } else {
            (0, 0, 1, 1, 0, 1)
        }
    } else if y0 < z0 {
        (0, 0, 1, 0, 1, 1)
    } else if x0 < z0 {
        (0, 1, 0, 0, 1, 1)
    } else {
        (0, 1, 0, 1, 1, 0)
    };
    let ii = (i & 255) as usize;
    let jj = (j & 255) as usize;
    let kk = (k & 255) as usize;
    32.0 * (corner(p, x0, y0, z0, ii, jj, kk)
        + corner(
            p,
            x0 - f64::from(i1) + 1.0 / 6.0,
            y0 - f64::from(j1) + 1.0 / 6.0,
            z0 - f64::from(k1) + 1.0 / 6.0,
            ii + i1 as usize,
            jj + j1 as usize,
            kk + k1 as usize,
        )
        + corner(
            p,
            x0 - f64::from(i2) + 2.0 / 6.0,
            y0 - f64::from(j2) + 2.0 / 6.0,
            z0 - f64::from(k2) + 2.0 / 6.0,
            ii + i2 as usize,
            jj + j2 as usize,
            kk + k2 as usize,
        )
        + corner(
            p,
            x0 - 1.0 + 3.0 / 6.0,
            y0 - 1.0 + 3.0 / 6.0,
            z0 - 1.0 + 3.0 / 6.0,
            ii + 1,
            jj + 1,
            kk + 1,
        ))
}

#!/usr/bin/env python3
"""Render "Emerald Treehouse", the original fantasy background music for Space.

Every melody, counter-melody, chord progression, harp figure, pizzicato line
and percussion groove in this file was composed for Space. The renderer uses
pure deterministic physical and spectral synthesis in NumPy with zero external
samples or recordings: a studio wood-and-felt piano, a crystal music box,
a baroque lute-harp, double-reed oboe, airy wooden flute, solo violin, pizzicato
and bowed string ensemble, warm fingered bass, and a delicate forest percussion
kit, mixed through circular stereo ping-pong delay and a unit-energy stereo
hall impulse response.

The piece loops every 88 bars (3:23.08) at 104 BPM in A minor / C major. Eleven
eight-bar sections move from a twinkling canopy dawn intro through the
circle-of-fifths wizard-treehouse theme (oboe, music box and lute-harp), a
flute-and-oboe dialogue variation, and the two-part soaring chorus, into a
quiet moonlit-library piano-and-harp interlude, a starlight bridge, a playful
chamber return, a grand full-ensemble finale chorus, and a firefly dusk
wind-down that leads seamlessly back into bar 1. Every note, delay tap and
reverb tail wraps circularly across the loop boundary, and an 8,192-sample copy
of the loop tail primes the Vorbis decoder before loopStart.

Usage:
    python3 client/tools/generate-bgm.py emerald-treehouse.wav
    ffmpeg -i emerald-treehouse.wav -c:a vorbis -strict experimental -q:a 6 \\
        -metadata title="Emerald Treehouse" -metadata artist="Space" -metadata album="Space" \\
        -metadata comment="Original fantasy composition for Space; deterministic synthesis from client/tools/generate-bgm.py; no samples." \\
        client/src/assets/audio/emerald-treehouse.ogg

Mastered to -19.6 LUFS integrated (BS.1770) so the in-game music and effect
buses keep their exact balance.
"""

from __future__ import annotations

import argparse
import math
import wave
from pathlib import Path
from typing import Callable

import numpy as np

SAMPLE_RATE = 48_000
BPM = 104.0
BEATS_PER_BAR = 4
BARS_PER_SECTION = 8
SECTION_COUNT = 11
BAR_COUNT = BARS_PER_SECTION * SECTION_COUNT  # 88 bars (~3:23.08)
SECONDS_PER_BEAT = 60.0 / BPM
CODEC_PREROLL_FRAMES = 8_192
LOOP_FRAMES = (round(BAR_COUNT * BEATS_PER_BAR * SECONDS_PER_BEAT * SAMPLE_RATE) // 64) * 64
FRAME_COUNT = CODEC_PREROLL_FRAMES + LOOP_FRAMES
assert FRAME_COUNT % 64 == 0
LOOP_SECONDS = LOOP_FRAMES / SAMPLE_RATE
DURATION_SECONDS = FRAME_COUNT / SAMPLE_RATE
TARGET_LUFS = -19.6
TITLE = "Emerald Treehouse"

PITCH_CLASSES = {
    "C": 0, "C#": 1, "Db": 1, "D": 2, "D#": 3, "Eb": 3, "E": 4, "E#": 5, "F": 5,
    "F#": 6, "Gb": 6, "G": 7, "G#": 8, "Ab": 8, "A": 9, "A#": 10, "Bb": 10, "B": 11,
}


def midi_note(name: str) -> int:
    return (int(name[-1]) + 1) * 12 + PITCH_CLASSES[name[:-1]]


def midi_to_hz(midi: float) -> float:
    return 440.0 * (2.0 ** ((midi - 69.0) / 12.0))


def equal_power_pan(pan: float) -> tuple[float, float]:
    pan = float(np.clip(pan, -1.0, 1.0))
    angle = (pan + 1.0) * math.pi / 4.0
    return math.cos(angle), math.sin(angle)


def add_circular(buf: np.ndarray, start_frame: int, chunk: np.ndarray) -> None:
    """Accumulate a stereo chunk into a circular stereo loop buffer."""
    n = len(buf)
    m = len(chunk)
    if m == 0:
        return
    start = start_frame % n
    if m >= n:
        for offset in range(0, m, n):
            add_circular(buf, start + offset, chunk[offset : min(offset + n, m)])
        return
    first = min(n - start, m)
    buf[start : start + first] += chunk[:first]
    rem = m - first
    if rem > 0:
        buf[:rem] += chunk[first:]


def add_mono_panned(buf: np.ndarray, start_frame: int, mono: np.ndarray, pan: float, gain: float = 1.0) -> None:
    left, right = equal_power_pan(pan)
    stereo = np.empty((len(mono), 2), dtype=np.float64)
    stereo[:, 0] = mono * (left * gain)
    stereo[:, 1] = mono * (right * gain)
    add_circular(buf, start_frame, stereo)


# ---------------------------------------------------------------------------
# Pure-NumPy Zero-Phase & Spectral Filter Primitives
# ---------------------------------------------------------------------------

def lp_resp(cutoff: float, order: int = 2) -> Callable[[np.ndarray], np.ndarray]:
    return lambda f: 1.0 / np.sqrt(1.0 + np.power(f / cutoff, 2 * order))


def hp_resp(cutoff: float, order: int = 2) -> Callable[[np.ndarray], np.ndarray]:
    return lambda f: 1.0 / np.sqrt(1.0 + np.power(cutoff / np.maximum(f, 1e-9), 2 * order))


def bp_resp(low_hz: float, high_hz: float, order: int = 2) -> Callable[[np.ndarray], np.ndarray]:
    return lambda f: hp_resp(low_hz, order)(f) * lp_resp(high_hz, order)(f)


def bell_eq(center: float, width_oct: float, db: float) -> Callable[[np.ndarray], np.ndarray]:
    lin = 10.0 ** (db / 20.0)

    def resp(f: np.ndarray) -> np.ndarray:
        dist = np.log2(np.maximum(f, 1e-6) / center) / width_oct
        return 1.0 + (lin - 1.0) * np.exp(-0.5 * dist * dist)

    return resp


def spectral_filter(signal: np.ndarray, response: Callable[[np.ndarray], np.ndarray]) -> np.ndarray:
    """Zero-phase spectral filter; preserves exact circular boundaries."""
    n = len(signal)
    if n < 4:
        return signal.copy()
    freqs = np.fft.rfftfreq(n, d=1.0 / SAMPLE_RATE)
    gains = response(np.maximum(freqs, 1e-9))
    if signal.ndim == 1:
        return np.fft.irfft(np.fft.rfft(signal) * gains, n=n)
    out = np.empty_like(signal)
    for ch in range(signal.shape[1]):
        out[:, ch] = np.fft.irfft(np.fft.rfft(signal[:, ch]) * gains, n=n)
    return out


def shaped_noise(length: int, low_hz: float, high_hz: float, rng: np.random.Generator, order: int = 2) -> np.ndarray:
    """Stationary Gaussian noise shaped with exact Butterworth band-pass PSD."""
    raw = rng.standard_normal(max(length, 8))
    filtered = spectral_filter(raw, bp_resp(low_hz, high_hz, order=order))
    return filtered[:length]


# ---------------------------------------------------------------------------
# Studio Instrument Synthesis (Deterministic, Pure NumPy, Zero Samples)
# ---------------------------------------------------------------------------

def synth_piano(
    midi: int,
    duration_sec: float,
    velocity: float,
    rng: np.random.Generator,
    warmth: float = 0.48,
) -> np.ndarray:
    """Inharmonic dual-string studio piano (warmth=0.45 clear; warmth=0.78 intimate felt)."""
    f0 = midi_to_hz(midi)
    vel = float(np.clip(velocity, 0.14, 1.0))
    pitch_norm = float(np.clip((72.0 - midi) / 36.0, -0.5, 1.25))
    ring_tail = 0.95 + 0.65 * warmth + 0.60 * max(0.0, pitch_norm)
    total_sec = duration_sec + ring_tail
    n = int(round(total_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

    stiffness = float(np.clip(0.00011 * (2.0 ** ((midi - 60.0) / 10.4)), 0.00003, 0.0020))
    rolloff_pow = (1.38 + 0.58 * warmth) - 0.40 * vel
    high_soften = 1.0 - 0.16 * float(np.clip((midi - 77.0) / 14.0, 0.0, 1.0))
    cutoff_hz = ((2700.0 - 1450.0 * warmth) + (3200.0 - 1100.0 * warmth) * (vel ** 1.25)) * high_soften
    attack_sec = (0.0034 + 0.0052 * warmth) - 0.0018 * vel
    prompt_tau = 0.15 + 0.09 * max(0.0, pitch_norm)
    sustain_tau = 2.05 + 1.25 * max(0.0, pitch_norm)

    rel_start = int(round(duration_sec * SAMPLE_RATE))
    damper = np.ones(n, dtype=np.float64)
    if rel_start < n:
        damper[rel_start:] = np.exp(-(t[rel_start:] - duration_sec) / (0.24 + 0.30 * warmth))
    fade = min(int(0.028 * SAMPLE_RATE), n)
    damper[-fade:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade)))

    att_n = max(10, int(round(attack_sec * SAMPLE_RATE)))
    att = np.ones(n, dtype=np.float64)
    att[:att_n] = np.sin(np.linspace(0.0, math.pi / 2.0, att_n)) ** (1.0 + 0.3 * warmth)

    detune_ratio = 2.0 ** ((0.78 + rng.uniform(-0.18, 0.18)) / 1200.0)
    out = np.zeros(n, dtype=np.float64)

    for k in range(1, 14):
        fk = k * f0 * math.sqrt(1.0 + stiffness * k * k)
        if fk >= 0.42 * SAMPLE_RATE:
            break
        strike = 0.30 + 0.70 * abs(math.sin(math.pi * k / 7.35))
        lpf = 1.0 / math.sqrt(1.0 + (fk / cutoff_hz) ** 4)
        amp = (1.0 / (k ** rolloff_pow)) * strike * lpf
        if amp < 1e-4:
            continue
        t_p = prompt_tau / (1.0 + 0.62 * ((k - 1) ** 1.28))
        t_s = sustain_tau / (1.0 + 0.42 * ((k - 1) ** 1.35))
        pmix = min(0.88, 0.53 + 0.07 * (k - 1))
        env = pmix * np.exp(-t / t_p) + (1.0 - pmix) * np.exp(-t / t_s)
        ph1 = rng.uniform(-0.14, 0.14)
        ph2 = rng.uniform(-0.14, 0.14)
        sig = 0.58 * np.sin(2.0 * math.pi * fk * t + ph1) + 0.42 * np.sin(2.0 * math.pi * (fk * detune_ratio) * t + ph2)
        out += amp * env * sig

    out *= att * damper

    thump_len = min(n, int(0.045 * SAMPLE_RATE))
    hi_band = 1150.0 - 560.0 * warmth
    thump = shaped_noise(thump_len, 90.0, hi_band, rng)
    tt = np.arange(thump_len, dtype=np.float64) / SAMPLE_RATE
    thump_att = np.sin(np.minimum(tt / 0.0025, 1.0) * math.pi / 2.0)
    out[:thump_len] += thump * thump_att * np.exp(-tt / 0.0075) * (0.06 + 0.03 * warmth) * vel

    low_trim = 1.0 - 0.17 * float(np.clip((60.0 - midi) / 24.0, -0.3, 1.0))
    high_trim = 1.0 - 0.14 * float(np.clip((midi - 80.0) / 14.0, 0.0, 1.0))
    return out * (vel ** 1.3) * low_trim * high_trim * 0.47


def synth_lute_harp(midi: int, velocity: float, rng: np.random.Generator, crisp: float = 0.78) -> np.ndarray:
    """Baroque wizard-lute / concert harp hybrid (crisp=0.80 lute; crisp=0.45 soft harp)."""
    f0 = midi_to_hz(midi)
    vel = float(np.clip(velocity, 0.15, 1.0))
    pitch_scale = float(np.clip((72.0 - midi) / 32.0, -0.4, 1.1))
    total_sec = 1.45 + 0.65 * max(0.0, pitch_scale)
    n = int(round(total_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

    att_n = max(6, int((0.0032 - 0.0014 * crisp) * SAMPLE_RATE))
    att = np.ones(n, dtype=np.float64)
    att[:att_n] = np.sin(np.linspace(0.0, math.pi / 2.0, att_n))

    out = np.zeros(n, dtype=np.float64)
    base_tau = (1.15 - 0.25 * crisp) + 0.65 * max(0.0, pitch_scale)
    rolloff = 1.48 - 0.32 * crisp
    cutoff = 2000.0 + 2400.0 * crisp + 1600.0 * vel

    for k in range(1, 13):
        fk = k * f0 * math.sqrt(1.0 + 0.000035 * k * k)
        if fk >= 0.42 * SAMPLE_RATE:
            break
        pluck = 0.25 + 0.75 * abs(math.sin(math.pi * k * (0.24 - 0.07 * crisp)))
        lpf = 1.0 / math.sqrt(1.0 + (fk / cutoff) ** 4)
        amp = (1.0 / (k ** rolloff)) * pluck * lpf
        tau_k = base_tau / (1.0 + 0.65 * ((k - 1) ** 1.32))
        out += amp * np.exp(-t / tau_k) * np.sin(2.0 * math.pi * fk * t)

    br_n = min(n, int(0.012 * SAMPLE_RATE))
    br = shaped_noise(br_n, 500.0, 3200.0, rng)
    out[:br_n] += br * att[:br_n] * np.exp(-t[:br_n] / 0.0025) * (0.045 + 0.035 * crisp) * vel

    fade = min(int(0.035 * SAMPLE_RATE), n)
    out[-fade:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade)))
    return out * att * (vel ** 1.2) * 0.29


def synth_music_box(midi: int, velocity: float, rng: np.random.Generator, brightness: float = 0.65) -> np.ndarray:
    """Twinkling crystal music box / celesta tine."""
    f0 = midi_to_hz(midi)
    vel = float(np.clip(velocity, 0.15, 1.0))
    total_sec = 1.40
    n = int(round(total_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

    att_n = max(6, int(0.0018 * SAMPLE_RATE))
    att = np.ones(n, dtype=np.float64)
    att[:att_n] = np.sin(np.linspace(0.0, math.pi / 2.0, att_n))

    out = np.zeros(n, dtype=np.float64)
    for ratio, amp, tau in [(1.0, 1.0, 0.58), (2.001, 0.22 * brightness, 0.28), (3.998, 0.16 * brightness, 0.11), (6.24, 0.07 * brightness, 0.042)]:
        fk = f0 * ratio
        if fk < 0.42 * SAMPLE_RATE:
            out += amp * np.exp(-t / tau) * np.sin(2.0 * math.pi * fk * t)

    cl_n = min(n, int(0.007 * SAMPLE_RATE))
    cl = shaped_noise(cl_n, 2200.0, 7000.0, rng)
    out[:cl_n] += cl * att[:cl_n] * np.exp(-t[:cl_n] / 0.0016) * 0.045 * vel * brightness

    fade = min(int(0.03 * SAMPLE_RATE), n)
    out[-fade:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade)))
    high_trim = 1.0 - 0.20 * float(np.clip((midi - 84.0) / 14.0, 0.0, 1.0))
    return out * att * (vel ** 1.2) * high_trim * 0.27


def synth_pizzicato(midi: int, velocity: float, rng: np.random.Generator) -> np.ndarray:
    """Playful woody pizzicato strings."""
    f0 = midi_to_hz(midi)
    vel = float(np.clip(velocity, 0.15, 1.0))
    total_sec = 0.46
    n = int(round(total_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

    att_n = max(10, int(0.0030 * SAMPLE_RATE))
    att = np.ones(n, dtype=np.float64)
    att[:att_n] = np.sin(np.linspace(0.0, math.pi / 2.0, att_n))

    pitch_drop = 1.0 + 0.011 * np.exp(-t / 0.014)
    phase = 2.0 * math.pi * np.cumsum(f0 * pitch_drop) / SAMPLE_RATE
    out = np.zeros(n, dtype=np.float64)
    for k, (amp, tau) in enumerate([(1.0, 0.16), (0.58, 0.11), (0.30, 0.07), (0.15, 0.042)], start=1):
        if k * f0 < 0.42 * SAMPLE_RATE:
            out += amp * np.exp(-t / tau) * np.sin(k * phase)

    th_n = min(n, int(0.014 * SAMPLE_RATE))
    th = shaped_noise(th_n, 240.0, 1050.0, rng)
    out[:th_n] += th * att[:th_n] * np.exp(-t[:th_n] / 0.0032) * 0.08 * vel

    fade = min(int(0.02 * SAMPLE_RATE), n)
    out[-fade:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade)))
    return out * att * (vel ** 1.2) * 0.28


def synth_solo_phrase(
    notes: list[tuple[float, float, str, float]],
    loop_frames: int,
    rng: np.random.Generator,
    kind: str = "oboe",
    pan: float = 0.10,
    gain: float = 1.0,
) -> np.ndarray:
    """Expressive legato solo voice: 'oboe', 'flute', or 'violin'."""
    buf = np.zeros((loop_frames, 2), dtype=np.float64)
    for idx, (beat, dur_b, name, vel) in enumerate(notes):
        m = midi_note(name)
        start_f = int(round(beat * SECONDS_PER_BEAT * SAMPLE_RATE))
        dur_s = dur_b * SECONDS_PER_BEAT
        tail_s = 0.22 if kind == "violin" else 0.16
        n = int(round((dur_s + tail_s) * SAMPLE_RATE))
        t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

        f_target = midi_to_hz(m)
        if idx > 0:
            pb, pd, pn, _ = notes[idx - 1]
            pm = midi_note(pn)
            if abs((pb + pd) - beat) < 0.24 and abs(m - pm) <= 8:
                glide_tau = 0.034 if kind == "violin" else 0.022
                freq = f_target + (midi_to_hz(pm) - f_target) * np.exp(-t / glide_tau)
            else:
                freq = f_target * (1.0 - (0.0 if kind == "violin" else 0.008 * np.exp(-t / 0.020)))
        else:
            freq = f_target * (1.0 - (0.0 if kind == "violin" else 0.008 * np.exp(-t / 0.020)))

        vib_rate = 5.4 if kind == "violin" else 5.1
        vib_max = 0.0055 if kind == "violin" else 0.0042
        vib_depth = vib_max * np.clip((t - 0.17) / 0.25, 0.0, 1.0)
        freq = freq * (1.0 + vib_depth * np.sin(2.0 * math.pi * vib_rate * t))
        phase = 2.0 * math.pi * np.cumsum(freq) / SAMPLE_RATE

        if kind == "oboe":
            voice = (
                0.72 * np.sin(phase)
                + 0.95 * np.sin(2.0 * phase)
                + 0.62 * np.sin(3.0 * phase)
                + 0.28 * np.sin(4.0 * phase)
                + 0.12 * np.sin(5.0 * phase)
            ) * 0.62
            att_ms = 0.030
            lpf_cut = 3100.0
        elif kind == "violin":
            ph2 = 2.0 * math.pi * np.cumsum(freq * (2.0 ** (2.2 / 1200.0))) / SAMPLE_RATE
            w1 = sum(a * np.sin(k * phase) for k, a in enumerate([1.0, 0.62, 0.42, 0.26, 0.17, 0.11, 0.07], start=1))
            w2 = sum(a * np.sin(k * ph2) for k, a in enumerate([1.0, 0.62, 0.42, 0.26, 0.17, 0.11, 0.07], start=1))
            voice = (0.60 * w1 + 0.40 * w2) * 0.56
            att_ms = 0.075
            lpf_cut = 2950.0
        else:  # flute
            tone = 1.00 * np.sin(phase) + 0.28 * np.sin(2.0 * phase) + 0.08 * np.sin(3.0 * phase)
            lo_c = min(f_target * 1.4, 2400.0)
            hi_c = max(lo_c + 600.0, min(f_target * 3.6, 5800.0))
            chiff = shaped_noise(n, lo_c, hi_c, rng)
            voice = tone + chiff * (0.13 * np.exp(-t / 0.034) + 0.018)
            att_ms = 0.042
            lpf_cut = 6200.0

        att_n = min(n, max(16, int(att_ms * SAMPLE_RATE)))
        env = np.ones(n, dtype=np.float64)
        env[:att_n] = 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, att_n)))
        body_t = np.clip(t / max(dur_s, 0.08), 0.0, 1.0)
        phrase_shape = 0.82 + 0.18 * np.sin(body_t * math.pi)
        rel_s = min(n, int(round(dur_s * SAMPLE_RATE)))
        if rel_s < n:
            env[rel_s:] = 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, n - rel_s)))

        shaped = voice * env * phrase_shape
        if kind in ("oboe", "violin"):
            resp = lp_resp(lpf_cut, 2) if kind == "oboe" else (lambda f: lp_resp(lpf_cut, 3)(f) * bell_eq(420.0, 1.1, 2.2)(f))
            shaped = spectral_filter(shaped, resp)

        high_trim = 1.0 - 0.20 * float(np.clip((m - 79.0) / 14.0, 0.0, 1.0))
        sig = shaped * vel * high_trim * 0.19 * gain
        add_mono_panned(buf, start_f, sig, pan=pan)
    return buf


def synth_strings_pad(
    midis: list[int],
    duration_sec: float,
    rng: np.random.Generator,
    level: float = 0.65,
    attack_sec: float = 0.50,
    release_sec: float = 0.90,
    cutoff_hz: float = 2000.0,
) -> np.ndarray:
    """Lush detuned orchestral string ensemble."""
    total_sec = duration_sec + release_sec
    n = int(round(total_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

    env = np.ones(n, dtype=np.float64)
    att_n = min(n, max(32, int(round(attack_sec * SAMPLE_RATE))))
    env[:att_n] = 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, att_n)))
    rel_s = min(n, int(round(duration_sec * SAMPLE_RATE)))
    if rel_s < n:
        env[rel_s:] = 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, n - rel_s)))

    stereo = np.zeros((n, 2), dtype=np.float64)
    detunes = (-10.8, -3.6, 3.9, 11.0)
    pans = (-0.75, -0.25, 0.25, 0.75)
    norm = 1.0 / math.sqrt(max(1, len(midis)) * len(detunes))

    for m in midis:
        f0 = midi_to_hz(m)
        for d_c, p in zip(detunes, pans):
            ratio = 2.0 ** ((d_c + rng.uniform(-0.8, 0.8)) / 1200.0)
            freq = f0 * ratio
            vr = rng.uniform(0.22, 0.42)
            vp = rng.uniform(0.0, 2.0 * math.pi)
            inst_f = freq * (1.0 + 0.0018 * np.sin(2.0 * math.pi * vr * t + vp))
            phase = 2.0 * math.pi * np.cumsum(inst_f) / SAMPLE_RATE + rng.uniform(0.0, 2.0 * math.pi)
            voice = np.zeros(n, dtype=np.float64)
            for k in range(1, 8):
                if k * freq < 4500.0:
                    voice += (1.0 / (k ** 0.94)) * np.sin(k * phase)
            left, right = equal_power_pan(p)
            stereo[:, 0] += voice * left * norm
            stereo[:, 1] += voice * right * norm

    stereo = spectral_filter(stereo, lp_resp(cutoff_hz, 3))
    return stereo * env[:, None] * level * 0.16


def synth_bass(midi: int, duration_sec: float, velocity: float = 0.8, soft: bool = False) -> np.ndarray:
    """Warm finger-plucked melodic bass."""
    f0 = midi_to_hz(midi)
    total_sec = duration_sec + (0.28 if soft else 0.15)
    n = int(round(total_sec * SAMPLE_RATE))
    t = np.arange(n, dtype=np.float64) / SAMPLE_RATE

    att_n = max(12, int((0.024 if soft else 0.006) * SAMPLE_RATE))
    att = np.ones(n, dtype=np.float64)
    att[:att_n] = np.sin(np.linspace(0.0, math.pi / 2.0, att_n))

    rel_s = min(n, int(round(duration_sec * SAMPLE_RATE)))
    rel = np.ones(n, dtype=np.float64)
    if rel_s < n:
        rel[rel_s:] = np.exp(-(t[rel_s:] - duration_sec) / (0.14 if soft else 0.050))
    fade = min(int(0.02 * SAMPLE_RATE), n)
    rel[-fade:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, fade)))

    h2 = 0.25 if soft else 0.40
    h3 = 0.06 if soft else 0.15
    sig = (
        1.00 * np.exp(-t / 1.7) * np.sin(2.0 * math.pi * f0 * t)
        + h2 * np.exp(-t / 0.50) * np.sin(2.0 * math.pi * 2.0 * f0 * t)
        + h3 * np.exp(-t / 0.18) * np.sin(2.0 * math.pi * 3.0 * f0 * t)
    )
    return sig * att * rel * velocity * 0.24


def build_perc_kit(rng: np.random.Generator) -> dict[str, np.ndarray]:
    kit: dict[str, np.ndarray] = {}

    nk = int(0.15 * SAMPLE_RATE)
    tk = np.arange(nk, dtype=np.float64) / SAMPLE_RATE
    fk = 108.0 * np.exp(-tk / 0.030) + 47.0
    kit["kick"] = np.sin(2.0 * math.pi * np.cumsum(fk) / SAMPLE_RATE) * np.sin(np.minimum(tk / 0.0035, 1.0) * math.pi / 2.0) * np.exp(-tk / 0.052) * 0.24

    ns = int(0.11 * SAMPLE_RATE)
    ts = np.arange(ns, dtype=np.float64) / SAMPLE_RATE
    wood = 0.55 * np.sin(2.0 * math.pi * 510.0 * ts) * np.exp(-ts / 0.010) + 0.35 * np.sin(2.0 * math.pi * 1320.0 * ts) * np.exp(-ts / 0.008)
    brush = shaped_noise(ns, 2000.0, 6800.0, rng)
    att_s = np.sin(np.minimum(ts / 0.002, 1.0) * math.pi / 2.0)
    kit["rim"] = (wood * 0.35 + brush * att_s * np.exp(-ts / 0.030) * 0.34) * 0.18

    nh = int(0.055 * SAMPLE_RATE)
    th = np.arange(nh, dtype=np.float64) / SAMPLE_RATE
    sh = shaped_noise(nh, 5400.0, 11200.0, rng)
    kit["shaker"] = sh * np.sin(np.minimum(th / 0.006, 1.0) * math.pi / 2.0) * np.exp(-th / 0.016) * 0.11

    nt = int(0.65 * SAMPLE_RATE)
    tt = np.arange(nt, dtype=np.float64) / SAMPLE_RATE
    tri = (
        0.58 * np.sin(2.0 * math.pi * 4186.0 * tt) * np.exp(-tt / 0.26)
        + 0.38 * np.sin(2.0 * math.pi * 6310.0 * tt) * np.exp(-tt / 0.16)
        + 0.22 * np.sin(2.0 * math.pi * 8820.0 * tt) * np.exp(-tt / 0.09)
    )
    kit["triangle"] = tri * np.sin(np.minimum(tt / 0.0018, 1.0) * math.pi / 2.0) * 0.068
    return kit


# ---------------------------------------------------------------------------
# Spatial FX, Loudness & Mastering
# ---------------------------------------------------------------------------

def circular_ping_pong_delay(
    stereo: np.ndarray,
    delay_frames: int,
    feedback: float = 0.32,
    wet: float = 0.22,
    lpf_hz: float = 2800.0,
) -> np.ndarray:
    out = np.zeros_like(stereo)
    tap = spectral_filter(stereo, lambda f: hp_resp(220.0, 2)(f) * lp_resp(lpf_hz, 2)(f))
    cur_l = tap[:, 0].copy()
    cur_r = tap[:, 1].copy()
    gain = wet
    for step in range(1, 6):
        shift = (step * delay_frames) % len(stereo)
        if step % 2 == 1:
            out[:, 0] += np.roll(cur_r, shift) * gain
            out[:, 1] += np.roll(cur_l, shift) * gain
        else:
            out[:, 0] += np.roll(cur_l, shift) * gain
            out[:, 1] += np.roll(cur_r, shift) * gain
        gain *= feedback
        cur_l = spectral_filter(cur_l, lp_resp(lpf_hz * (0.85 ** step), 1))
        cur_r = spectral_filter(cur_r, lp_resp(lpf_hz * (0.85 ** step), 1))
    return out


def build_reverb_ir(rt60_low: float = 2.3, rt60_high: float = 1.22, seed: int = 64) -> np.ndarray:
    """Unit-L2-energy stereo forest-hall impulse response."""
    rng = np.random.default_rng(seed)
    ir_len = int(round((rt60_low * 1.1) * SAMPLE_RATE))
    t = np.arange(ir_len, dtype=np.float64) / SAMPLE_RATE
    ir = np.zeros((ir_len, 2), dtype=np.float64)

    for sec, pan, amp in [(0.009, -0.45, 0.048), (0.015, 0.52, 0.038), (0.023, -0.60, 0.030), (0.032, 0.38, 0.022)]:
        idx = int(round(sec * SAMPLE_RATE))
        if idx < ir_len:
            left, right = equal_power_pan(pan)
            ir[idx, 0] += amp * left
            ir[idx, 1] += amp * right

    pre_n = int(0.020 * SAMPLE_RATE)
    bloom_n = int(0.042 * SAMPLE_RATE)
    fade_in = np.zeros(ir_len, dtype=np.float64)
    fade_in[pre_n : pre_n + bloom_n] = 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, bloom_n)))
    fade_in[pre_n + bloom_n :] = 1.0

    t_s = np.maximum(t - 0.020, 0.0)
    tau_l = rt60_low / 6.9078
    tau_h = rt60_high / 6.9078
    for ch in range(2):
        low_band = shaped_noise(ir_len, 190.0, 1100.0, rng)
        high_band = shaped_noise(ir_len, 1100.0, 6200.0, rng)
        ir[:, ch] += (low_band * np.exp(-t_s / tau_l) * 0.66 + high_band * np.exp(-t_s / tau_h) * 0.40) * fade_in

    end_f = int(0.12 * SAMPLE_RATE)
    ir[-end_f:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, end_f)))[:, None]
    l2 = math.sqrt(float(np.mean(np.sum(np.square(ir), axis=0))))
    ir /= max(l2, 1e-9)
    return ir


def convolve_reverb_bus(send_bus: np.ndarray, ir: np.ndarray) -> np.ndarray:
    """Convolve a summed stereo reverb send bus circularly across the loop."""
    n = len(send_bus)
    ir_pad = np.zeros((n, 2), dtype=np.float64)
    m = min(n, len(ir))
    ir_pad[:m] = ir[:m]
    wet_sig = np.empty_like(send_bus)
    for ch in range(2):
        wet_sig[:, ch] = np.fft.irfft(np.fft.rfft(send_bus[:, ch]) * np.fft.rfft(ir_pad[:, ch]), n=n)
    return spectral_filter(wet_sig, lambda f: hp_resp(175.0, 2)(f) * lp_resp(6800.0, 1)(f))


def k_weighting(f: np.ndarray) -> np.ndarray:
    z = np.exp(-2j * math.pi * f / SAMPLE_RATE)

    def biquad(b: tuple[float, ...], a: tuple[float, ...]) -> np.ndarray:
        return np.abs((b[0] + b[1] * z + b[2] * z * z) / (a[0] + a[1] * z + a[2] * z * z))

    shelf = biquad(
        (1.53512485958697, -2.69169618940638, 1.19839281085285),
        (1.0, -1.69065929318241, 0.73248077421585),
    )
    rlb = biquad((1.0, -2.0, 1.0), (1.0, -1.99004745483398, 0.99007225036621))
    return shelf * rlb


def integrated_loudness(mix: np.ndarray) -> float:
    weighted = spectral_filter(mix.astype(np.float64), k_weighting)
    block = round(0.4 * SAMPLE_RATE)
    hop = round(0.1 * SAMPLE_RATE)
    power = np.sum(np.square(weighted), axis=1)
    cumulative = np.concatenate(([0.0], np.cumsum(power)))
    starts = np.arange(0, len(power) - block, hop)
    blocks = (cumulative[starts + block] - cumulative[starts]) / block
    loud = -0.691 + 10.0 * np.log10(np.maximum(blocks, 1e-12))
    gated = blocks[loud > -70.0]
    if len(gated) == 0:
        return -70.0
    relative = -0.691 + 10.0 * np.log10(np.mean(gated)) - 10.0
    gated = blocks[(loud > -70.0) & (loud > relative)]
    return float(-0.691 + 10.0 * np.log10(np.mean(gated)))


def master_loop(mix: np.ndarray) -> np.ndarray:
    mix = mix - np.mean(mix, axis=0, keepdims=True)
    mix = spectral_filter(
        mix,
        lambda f: (
            hp_resp(28.0, 2)(f)
            * bell_eq(240.0, 1.0, 0.3)(f)
            * bell_eq(6200.0, 1.0, 0.7)(f)
            * lp_resp(15_000.0, 1)(f)
        ),
    )
    peak_pre = max(float(np.max(np.abs(mix))), 1e-9)
    mix = mix / peak_pre
    mix = np.tanh(mix * 0.70) / math.tanh(0.70)

    gain = 10.0 ** ((TARGET_LUFS - integrated_loudness(mix)) / 20.0)
    peak_limit = 10.0 ** (-1.5 / 20.0)
    gain = min(gain, peak_limit / max(float(np.max(np.abs(mix))), 1e-9))
    out = np.clip(mix * gain, -1.0, 1.0)
    out = out - np.mean(out, axis=0, keepdims=True)
    return out.astype(np.float32)


# ---------------------------------------------------------------------------
# Full 88-Bar (3:23) Composition: "Emerald Treehouse"
# ---------------------------------------------------------------------------

NoteEvent = tuple[float, float, str, float]


def shift_events(events: list[NoteEvent], offset_beats: float, vel_scale: float = 1.0) -> list[NoteEvent]:
    return [(b + offset_beats, d, n, v * vel_scale) for (b, d, n, v) in events]


def place_piano_events(
    buf: np.ndarray,
    events: list[NoteEvent],
    rng: np.random.Generator,
    warmth: float = 0.45,
    gain: float = 1.0,
    pan_bias: float = 0.04,
) -> None:
    for beat, dur_b, name, vel in events:
        m = midi_note(name)
        s = beat * SECONDS_PER_BEAT + rng.uniform(-0.004, 0.004)
        sig = synth_piano(m, dur_b * SECONDS_PER_BEAT * 1.12, vel * rng.uniform(0.96, 1.04), rng, warmth=warmth)
        pan = float(np.clip((m - 62.0) / 36.0 * 0.28 + pan_bias, -0.35, 0.35))
        add_mono_panned(buf, int(round(s * SAMPLE_RATE)), sig, pan=pan, gain=gain)


def place_mbox_events(
    buf: np.ndarray,
    events: list[NoteEvent],
    rng: np.random.Generator,
    pan: float = -0.18,
    gain: float = 0.88,
    octave_shift: int = 0,
) -> None:
    for beat, _dur_b, name, vel in events:
        m = midi_note(name) + 12 * octave_shift
        s = beat * SECONDS_PER_BEAT + rng.uniform(-0.003, 0.003)
        sig = synth_music_box(m, vel, rng)
        add_mono_panned(buf, int(round(s * SAMPLE_RATE)), sig, pan=pan, gain=gain)


def place_harp_sweep(
    buf: np.ndarray,
    start_beat: float,
    notes: list[str],
    rng: np.random.Generator,
    step_ms: float = 36.0,
    vel: float = 0.56,
    crisp: float = 0.55,
) -> None:
    k = max(1, len(notes) - 1)
    start_sec = start_beat * SECONDS_PER_BEAT
    for i, name in enumerate(notes):
        s = start_sec + i * (step_ms / 1000.0)
        pan = -0.52 + 1.04 * (i / k)
        sig = synth_lute_harp(midi_note(name), vel * (0.85 + 0.15 * (i / k)), rng, crisp=crisp)
        add_mono_panned(buf, int(round(s * SAMPLE_RATE)), sig, pan=pan)


# --- Melodic Themes (relative to beat 0.0 of each 8-bar section) ---

INTRO_MBOX: list[NoteEvent] = [
    (0.0, 1.5, "E5", 0.66), (1.5, 0.5, "A5", 0.72), (2.0, 2.0, "C6", 0.74),
    (4.0, 1.5, "A5", 0.68), (5.5, 0.5, "G5", 0.64), (6.0, 2.0, "E5", 0.68),
    (8.0, 1.5, "F5", 0.68), (9.5, 0.5, "A5", 0.74), (10.0, 2.0, "D6", 0.76),
    (12.0, 2.0, "B5", 0.72), (14.0, 2.0, "E5", 0.66),
    (16.0, 1.0, "E5", 0.68), (17.0, 0.5, "A5", 0.74), (17.5, 0.5, "B5", 0.76), (18.0, 2.0, "C6", 0.78),
    (20.0, 1.5, "A5", 0.74), (21.5, 0.5, "G5", 0.68), (22.0, 2.0, "F5", 0.72),
    (24.0, 1.5, "D5", 0.68), (25.5, 0.5, "F5", 0.72), (26.0, 2.0, "A5", 0.76),
    (28.0, 2.0, "G#5", 0.76), (30.0, 1.0, "A5", 0.74), (31.0, 1.0, "B5", 0.78),
]

THEME_A1: list[NoteEvent] = [
    (0.0, 0.5, "E5", 0.76), (0.5, 0.5, "A5", 0.82), (1.0, 0.5, "B5", 0.84), (1.5, 1.0, "C6", 0.88), (2.5, 0.5, "B5", 0.78), (3.0, 1.0, "A5", 0.80),
    (4.0, 0.5, "F5", 0.76), (4.5, 0.5, "A5", 0.82), (5.0, 0.5, "C6", 0.84), (5.5, 1.0, "D6", 0.88), (6.5, 0.5, "C6", 0.80), (7.0, 1.0, "A5", 0.80),
    (8.0, 0.5, "D5", 0.76), (8.5, 0.5, "G5", 0.82), (9.0, 0.5, "A5", 0.84), (9.5, 1.0, "B5", 0.88), (10.5, 0.5, "A5", 0.78), (11.0, 1.0, "G5", 0.78),
    (12.0, 1.5, "E5", 0.82), (13.5, 0.5, "G5", 0.78), (14.0, 1.8, "C6", 0.84),
    (16.0, 0.5, "A5", 0.82), (16.5, 0.5, "G5", 0.78), (17.0, 0.5, "F5", 0.78), (17.5, 0.5, "E5", 0.74), (18.0, 1.0, "F5", 0.80), (19.0, 1.0, "A5", 0.84),
    (20.0, 1.0, "B5", 0.86), (21.0, 0.5, "A5", 0.80), (21.5, 0.5, "F5", 0.78), (22.0, 1.8, "D5", 0.76),
    (24.0, 1.5, "A5", 0.84), (25.5, 0.5, "B5", 0.82), (26.0, 1.8, "E5", 0.78),
    (28.0, 1.5, "G#5", 0.84), (29.5, 0.5, "A5", 0.80), (30.0, 1.0, "B5", 0.86), (31.0, 1.0, "E5", 0.76),
]

THEME_A2_FLUTE: list[NoteEvent] = [
    (0.0, 0.5, "E5", 0.76), (0.5, 0.5, "A5", 0.82), (1.0, 0.5, "B5", 0.84), (1.5, 0.75, "C6", 0.88), (2.25, 0.25, "D6", 0.82), (2.5, 0.5, "C6", 0.82), (3.0, 1.0, "A5", 0.80),
    (4.0, 0.5, "F5", 0.78), (4.5, 0.5, "A5", 0.82), (5.0, 0.5, "D6", 0.86), (5.5, 1.0, "E6", 0.88), (6.5, 0.5, "D6", 0.82), (7.0, 1.0, "A5", 0.80),
    (8.0, 0.5, "G5", 0.78), (8.5, 0.5, "B5", 0.84), (9.0, 0.5, "C6", 0.84), (9.5, 1.0, "D6", 0.88), (10.5, 0.5, "B5", 0.82), (11.0, 1.0, "G5", 0.80),
    (12.0, 1.0, "C6", 0.86), (13.0, 0.5, "B5", 0.80), (13.5, 0.5, "G5", 0.78), (14.0, 1.8, "E5", 0.80),
    (16.0, 0.5, "A5", 0.82), (16.5, 0.5, "B5", 0.82), (17.0, 1.0, "C6", 0.86), (18.0, 0.5, "A5", 0.80), (18.5, 0.5, "F5", 0.76), (19.0, 1.0, "C5", 0.74),
    (20.0, 0.5, "D5", 0.76), (20.5, 0.5, "F5", 0.80), (21.0, 1.0, "B5", 0.86), (22.0, 0.5, "A5", 0.80), (22.5, 1.5, "F5", 0.78),
    (24.0, 1.5, "B5", 0.86), (25.5, 0.5, "A5", 0.80), (26.0, 1.8, "E5", 0.78),
    (28.0, 1.0, "G#5", 0.84), (29.0, 0.5, "A5", 0.82), (29.5, 0.5, "B5", 0.86), (30.0, 1.8, "E6", 0.88),
]
THEME_A2_OBOE_HARMONY: list[NoteEvent] = [
    (1.5, 1.0, "A5", 0.64), (3.0, 1.0, "E5", 0.60),
    (5.5, 1.0, "A5", 0.66), (7.0, 1.0, "F5", 0.62),
    (9.5, 1.0, "G5", 0.66), (11.0, 1.0, "D5", 0.60),
    (12.0, 1.5, "G5", 0.64), (14.0, 1.8, "C5", 0.62),
    (17.0, 1.0, "F5", 0.64), (21.0, 1.0, "F5", 0.66),
    (24.0, 1.5, "E5", 0.66), (28.0, 1.5, "E5", 0.68), (30.0, 1.8, "B5", 0.70),
]

CHORUS_B: list[NoteEvent] = [
    (0.0, 1.5, "C6", 0.88), (1.5, 0.5, "B5", 0.80), (2.0, 1.0, "A5", 0.84), (3.0, 1.0, "E5", 0.78),
    (4.0, 1.0, "G5", 0.84), (5.0, 0.5, "A5", 0.82), (5.5, 0.5, "B5", 0.86), (6.0, 1.8, "D6", 0.88),
    (8.0, 1.5, "B5", 0.86), (9.5, 0.5, "A5", 0.80), (10.0, 1.0, "G5", 0.82), (11.0, 1.0, "E5", 0.76),
    (12.0, 1.5, "A5", 0.84), (13.5, 0.5, "B5", 0.80), (14.0, 1.8, "C6", 0.86),
    (16.0, 1.0, "D6", 0.88), (17.0, 0.5, "C6", 0.82), (17.5, 0.5, "B5", 0.80), (18.0, 1.0, "A5", 0.82), (19.0, 1.0, "F5", 0.76),
    (20.0, 1.5, "G#5", 0.84), (21.5, 0.5, "A5", 0.80), (22.0, 1.8, "B5", 0.86),
    (24.0, 2.0, "A5", 0.86), (26.0, 1.0, "E5", 0.76), (27.0, 1.0, "A5", 0.82),
    (28.0, 1.5, "C#6", 0.86), (29.5, 0.5, "B5", 0.80), (30.0, 1.8, "A5", 0.84),
]

CHORUS_C1: list[NoteEvent] = [
    (0.0, 1.5, "C6", 0.88), (1.5, 0.5, "B5", 0.82), (2.0, 1.0, "A5", 0.84), (3.0, 1.0, "C6", 0.86),
    (4.0, 1.5, "D6", 0.90), (5.5, 0.5, "C6", 0.82), (6.0, 1.8, "B5", 0.86),
    (8.0, 1.0, "B5", 0.86), (9.0, 0.5, "A5", 0.80), (9.5, 0.5, "G5", 0.80), (10.0, 1.8, "E5", 0.78),
    (12.0, 1.5, "A5", 0.84), (13.5, 0.5, "G5", 0.78), (14.0, 1.8, "E5", 0.76),
    (16.0, 1.0, "F5", 0.80), (17.0, 0.5, "G5", 0.78), (17.5, 0.5, "A5", 0.82), (18.0, 1.8, "D5", 0.76),
    (20.0, 1.0, "G5", 0.80), (21.0, 0.5, "A5", 0.80), (21.5, 0.5, "B5", 0.84), (22.0, 1.8, "G5", 0.80),
    (24.0, 2.0, "E5", 0.80), (26.0, 1.0, "G5", 0.76), (27.0, 1.0, "C6", 0.80),
    (28.0, 2.5, "B5", 0.78), (30.5, 1.5, "G5", 0.70),
]

INTERLUDE_PIANO: list[NoteEvent] = [
    (0.0, 1.5, "A5", 0.72), (1.5, 0.5, "G5", 0.64), (2.0, 2.0, "E5", 0.68),
    (4.5, 0.5, "D5", 0.62), (5.0, 1.0, "E5", 0.68), (6.0, 2.0, "G5", 0.72),
    (8.0, 1.5, "F5", 0.70), (9.5, 0.5, "E5", 0.64), (10.0, 1.5, "D5", 0.66), (11.5, 0.5, "C5", 0.60),
    (12.0, 2.5, "E5", 0.70), (15.0, 1.0, "G5", 0.64),
    (16.0, 1.5, "C6", 0.76), (17.5, 0.5, "B5", 0.68), (18.0, 1.5, "A5", 0.72), (19.5, 0.5, "E5", 0.64),
    (20.0, 1.5, "G5", 0.72), (21.5, 0.5, "F5", 0.66), (22.0, 2.0, "E5", 0.68),
    (24.0, 1.5, "F5", 0.70), (25.5, 0.5, "E5", 0.66), (26.0, 2.0, "D5", 0.68),
    (28.0, 2.0, "E5", 0.70), (30.5, 0.5, "F#5", 0.68), (31.0, 1.0, "G#5", 0.74),
]

BRIDGE_VIOLIN: list[NoteEvent] = [
    (0.0, 1.5, "A5", 0.80), (1.5, 0.5, "B5", 0.76), (2.0, 1.0, "C6", 0.84), (3.0, 1.0, "A5", 0.78),
    (4.0, 1.5, "B5", 0.84), (5.5, 0.5, "A5", 0.78), (6.0, 1.8, "G5", 0.80),
    (8.0, 1.0, "G5", 0.78), (9.0, 0.5, "A5", 0.78), (9.5, 0.5, "B5", 0.82), (10.0, 1.8, "E5", 0.76),
    (12.0, 1.5, "A5", 0.82), (13.5, 0.5, "G5", 0.76), (14.0, 1.8, "F5", 0.78),
    (16.0, 1.0, "F5", 0.78), (17.0, 0.5, "A5", 0.82), (17.5, 0.5, "B5", 0.84), (18.0, 1.8, "D6", 0.86),
    (20.0, 1.5, "B5", 0.86), (21.5, 0.5, "A5", 0.80), (22.0, 1.8, "G#5", 0.84),
    (24.0, 2.0, "A5", 0.86), (26.0, 1.0, "B5", 0.82), (27.0, 1.0, "C6", 0.86),
    (28.0, 1.5, "B5", 0.86), (29.5, 0.5, "A5", 0.80), (30.0, 1.0, "G#5", 0.84), (31.0, 1.0, "E5", 0.78),
]

FINALE_OBOE_COUNTER: list[NoteEvent] = [
    (0.0, 1.5, "A5", 0.70), (2.0, 1.0, "F5", 0.66), (3.0, 1.0, "C5", 0.62),
    (4.0, 1.0, "D5", 0.66), (6.0, 1.8, "B5", 0.72),
    (8.0, 1.5, "G5", 0.70), (10.0, 1.0, "E5", 0.66),
    (12.0, 1.5, "E5", 0.68), (14.0, 1.8, "A5", 0.72),
    (16.0, 1.0, "A5", 0.72), (18.0, 1.0, "F5", 0.68),
    (20.0, 1.5, "E5", 0.68), (22.0, 1.8, "G#5", 0.72),
    (24.0, 2.0, "E5", 0.70), (28.0, 1.5, "A5", 0.72), (30.0, 1.8, "E5", 0.68),
]

CHORUS_C2: list[NoteEvent] = [
    (0.0, 1.5, "C6", 0.90), (1.5, 0.5, "B5", 0.82), (2.0, 1.0, "A5", 0.84), (3.0, 1.0, "C6", 0.86),
    (4.0, 1.5, "D6", 0.92), (5.5, 0.5, "E6", 0.86), (6.0, 1.8, "B5", 0.86),
    (8.0, 1.0, "B5", 0.86), (9.0, 0.5, "A5", 0.80), (9.5, 0.5, "G5", 0.80), (10.0, 1.8, "E5", 0.78),
    (12.0, 1.5, "A5", 0.84), (13.5, 0.5, "B5", 0.80), (14.0, 1.8, "C6", 0.86),
    (16.0, 1.0, "D6", 0.86), (17.0, 0.5, "C6", 0.80), (17.5, 0.5, "A5", 0.82), (18.0, 1.8, "F5", 0.78),
    (20.0, 1.0, "G5", 0.82), (21.0, 0.5, "A5", 0.82), (21.5, 0.5, "B5", 0.86), (22.0, 1.8, "D6", 0.86),
    (24.0, 2.0, "C6", 0.86), (26.0, 1.0, "B5", 0.78), (27.0, 1.0, "G5", 0.76),
    (28.0, 2.5, "A5", 0.82), (30.5, 1.5, "E5", 0.74),
]

OUTRO_OBOE: list[NoteEvent] = [
    (0.0, 0.5, "F5", 0.72), (0.5, 0.5, "A5", 0.76), (1.0, 0.5, "C6", 0.78), (1.5, 1.5, "A5", 0.76), (3.0, 1.0, "F5", 0.70),
    (4.0, 1.5, "G5", 0.74), (5.5, 0.5, "A5", 0.72), (6.0, 2.0, "B5", 0.76),
    (8.0, 2.0, "G5", 0.74), (10.0, 2.0, "E5", 0.70),
    (12.0, 2.5, "A5", 0.72), (14.5, 1.5, "E5", 0.66),
]
OUTRO_MBOX: list[NoteEvent] = [
    (16.0, 1.5, "F5", 0.70), (17.5, 0.5, "A5", 0.74), (18.0, 2.0, "D6", 0.76),
    (20.0, 1.5, "B5", 0.72), (21.5, 0.5, "A5", 0.68), (22.0, 2.0, "F5", 0.70),
    (24.0, 1.5, "E5", 0.68), (25.5, 0.5, "A5", 0.72), (26.0, 2.0, "B5", 0.74),
    (28.0, 2.0, "G#5", 0.72), (30.0, 1.0, "B5", 0.70), (31.0, 1.0, "D5", 0.66),
]


# --- 88-Bar Master Harmonic & Rhythm Plan ---
BarPlan = tuple[list[str], str, str, list[str], float, str, float]

CIRCLE_A_BARS: list[BarPlan] = [
    (["A3", "C4", "E4", "A4"],  "A1", "E2", ["A3", "E4", "C5"],  0.00, "tiptoe", 0.80),
    (["D3", "F3", "A3", "D4"],  "D2", "A2", ["D4", "A4", "F5"],  0.00, "tiptoe", 0.80),
    (["G3", "B3", "D4", "G4"],  "G1", "D2", ["G3", "D4", "B4"],  0.00, "light",  0.80),
    (["C3", "E3", "G3", "C4"],  "C2", "G2", ["C4", "G4", "E5"],  0.00, "light",  0.80),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.28, "light",  0.80),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.36, "light",  0.80),
    (["E3", "A3", "B3", "E4"],  "E2", "B2", ["E4", "A4", "E5"],  0.42, "light",  0.80),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.50, "light",  0.80),
]

CIRCLE_A2_BARS: list[BarPlan] = [
    (["A3", "C4", "E4", "A4"],  "A1", "E2", ["A3", "E4", "C5"],  0.26, "light",  0.80),
    (["D3", "F3", "A3", "D4"],  "D2", "A2", ["D4", "A4", "F5"],  0.30, "light",  0.80),
    (["G3", "B3", "D4", "G4"],  "G1", "D2", ["G3", "D4", "B4"],  0.34, "light",  0.80),
    (["C3", "E3", "G3", "C4"],  "C2", "G2", ["C4", "G4", "E5"],  0.38, "light",  0.80),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.46, "groovy", 0.80),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.52, "groovy", 0.80),
    (["E3", "A3", "B3", "E4"],  "E2", "B2", ["E4", "A4", "E5"],  0.58, "groovy", 0.80),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.64, "groovy", 0.80),
]

CHORUS_B_BARS: list[BarPlan] = [
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4", "E5"],  0.76, "groovy", 0.72),
    (["G3", "B3", "D4", "G4"],  "G1", "D2", ["G3", "D4", "B4", "G5"],  0.80, "groovy", 0.72),
    (["E3", "G3", "B3", "D4"],  "E2", "B2", ["E4", "G4", "B4", "E5"],  0.78, "groovy", 0.72),
    (["A2", "E3", "G3", "C4"],  "A1", "E2", ["A3", "E4", "C5", "E5"],  0.76, "groovy", 0.72),
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "C5", "F5"],  0.80, "groovy", 0.72),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "B4", "E5"], 0.84, "groovy", 0.72),
    (["A2", "E3", "A3", "C4"],  "A1", "E2", ["A3", "E4", "C5"],        0.80, "groovy", 0.72),
    (["A2", "E3", "G3", "C#4"], "A1", "E2", ["A3", "E4", "C#5"],       0.74, "groovy", 0.72),
]

CHORUS_C1_BARS: list[BarPlan] = [
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4", "E5"],  0.84, "groovy", 0.72),
    (["G3", "B3", "D4", "G4"],  "G1", "D2", ["G3", "D4", "B4", "G5"],  0.88, "groovy", 0.72),
    (["E3", "G3", "B3", "D4"],  "E2", "B2", ["E4", "G4", "E5"],        0.80, "groovy", 0.72),
    (["A2", "E3", "G3", "C4"],  "A1", "E2", ["A3", "E4", "C5"],        0.74, "groovy", 0.72),
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],        0.66, "light",  0.65),
    (["G2", "D3", "F3", "B3"],  "G1", "D2", ["G3", "D4", "B4"],        0.58, "light",  0.65),
    (["C3", "E3", "G3", "B3"],  "C2", "G2", ["C4", "G4", "E5"],        0.46, "tiptoe", 0.55),
    (["E3", "G3", "B3", "D4"],  "E2", "B2", ["E4", "G4", "B4"],        0.34, "shaker", 0.50),
]

INTERLUDE_BARS: list[BarPlan] = [
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.30, "none", 0.42),
    (["E3", "G3", "B3", "D4"],  "E1", "B1", ["E3", "B3", "G4"],  0.32, "none", 0.42),
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],  0.34, "none", 0.42),
    (["C3", "E3", "G3", "B3"],  "C2", "G2", ["C4", "G4", "E5"],  0.32, "none", 0.42),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.38, "none", 0.45),
    (["E3", "G3", "B3", "D4"],  "E1", "B1", ["E3", "B3", "G4"],  0.40, "none", 0.45),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.44, "shaker", 0.50),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.48, "shaker", 0.55),
]

BRIDGE_BARS: list[BarPlan] = [
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],  0.54, "shaker", 0.65),
    (["G2", "D3", "F3", "B3"],  "G1", "D2", ["G3", "D4", "B4"],  0.58, "shaker", 0.65),
    (["C3", "E3", "G3", "B3"],  "C2", "G2", ["C4", "G4", "E5"],  0.60, "tiptoe", 0.68),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.62, "tiptoe", 0.70),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.66, "light",  0.74),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.70, "light",  0.76),
    (["A2", "E3", "A3", "C4"],  "A1", "E2", ["A3", "E4", "C5"],  0.72, "light",  0.78),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.74, "light",  0.80),
]

CHAMBER_A3_BARS: list[BarPlan] = [
    (["A3", "C4", "E4", "A4"],  "A1", "E2", ["A3", "E4", "C5"],  0.00, "shaker", 0.84),
    (["D3", "F3", "A3", "D4"],  "D2", "A2", ["D4", "A4", "F5"],  0.00, "shaker", 0.84),
    (["G3", "B3", "D4", "G4"],  "G1", "D2", ["G3", "D4", "B4"],  0.20, "tiptoe", 0.84),
    (["C3", "E3", "G3", "C4"],  "C2", "G2", ["C4", "G4", "E5"],  0.28, "tiptoe", 0.82),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.48, "light",  0.80),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.58, "groovy", 0.80),
    (["E3", "A3", "B3", "E4"],  "E2", "B2", ["E4", "A4", "E5"],  0.68, "groovy", 0.80),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.76, "groovy", 0.80),
]

FINALE_B2_BARS: list[BarPlan] = [
    (ch, br, bf, sn, min(0.92, sl + 0.08), "groovy", 0.76)
    for (ch, br, bf, sn, sl, _g, _c) in CHORUS_B_BARS
]

FINALE_C2_BARS: list[BarPlan] = [
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4", "E5"], 0.88, "groovy", 0.76),
    (["G3", "B3", "D4", "G4"],  "G1", "D2", ["G3", "D4", "B4", "G5"], 0.90, "groovy", 0.76),
    (["E3", "G3", "B3", "D4"],  "E2", "B2", ["E4", "G4", "B4", "E5"], 0.84, "groovy", 0.74),
    (["A2", "E3", "G3", "C4"],  "A1", "E2", ["A3", "E4", "C5", "E5"], 0.80, "groovy", 0.74),
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],       0.76, "groovy", 0.72),
    (["G2", "D3", "F3", "B3"],  "G1", "D2", ["G3", "D4", "B4"],       0.74, "light",  0.70),
    (["C3", "E3", "G3", "B3"],  "C2", "G2", ["C4", "G4", "E5"],       0.66, "light",  0.66),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],       0.58, "light",  0.62),
]

INTRO_BARS: list[BarPlan] = [
    (["A3", "C4", "E4", "A4"],  "A1", "E2", ["A3", "E4", "C5"],  0.16, "shaker", 0.65),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.18, "shaker", 0.65),
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],  0.20, "shaker", 0.68),
    (["E3", "A3", "B3", "E4"],  "E2", "B2", ["E4", "A4", "E5"],  0.22, "shaker", 0.70),
    (["A3", "C4", "E4", "A4"],  "A1", "E2", ["A3", "E4", "C5"],  0.22, "tiptoe", 0.74),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.24, "tiptoe", 0.76),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.26, "tiptoe", 0.78),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.30, "tiptoe", 0.80),
]

OUTRO_BARS: list[BarPlan] = [
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],  0.48, "tiptoe", 0.62),
    (["G2", "D3", "F3", "B3"],  "G1", "D2", ["G3", "D4", "B4"],  0.42, "tiptoe", 0.62),
    (["C3", "E3", "G3", "B3"],  "C2", "G2", ["C4", "G4", "E5"],  0.36, "shaker", 0.60),
    (["F3", "A3", "C4", "E4"],  "F1", "C2", ["F3", "C4", "A4"],  0.30, "shaker", 0.60),
    (["D3", "F3", "A3", "C4"],  "D2", "A2", ["D4", "A4", "F5"],  0.26, "shaker", 0.62),
    (["B2", "F3", "A3", "D4"],  "B1", "F2", ["B3", "F4", "D5"],  0.22, "shaker", 0.64),
    (["E3", "A3", "B3", "E4"],  "E2", "B2", ["E4", "A4", "E5"],  0.20, "shaker", 0.65),
    (["E3", "G#3", "B3", "D4"], "E2", "B2", ["E4", "G#4", "D5"], 0.18, "shaker", 0.65),
]

ALL_BARS: list[BarPlan] = (
    INTRO_BARS        # Sec 1: Bars 0-7   (Canopy Dawn Intro)
    + CIRCLE_A_BARS   # Sec 2: Bars 8-15  (Theme A1: Oboe + Music Box + Lute)
    + CIRCLE_A2_BARS  # Sec 3: Bars 16-23 (Theme A2: Flute + Oboe Dialogue)
    + CHORUS_B_BARS   # Sec 4: Bars 24-31 (Chorus B1)
    + CHORUS_C1_BARS  # Sec 5: Bars 32-39 (Chorus C1)
    + INTERLUDE_BARS  # Sec 6: Bars 40-47 (Moonlit Library Quiet Interlude)
    + BRIDGE_BARS     # Sec 7: Bars 48-55 (Starlight Alchemist Violin Bridge)
    + CHAMBER_A3_BARS # Sec 8: Bars 56-63 (Chamber Music-Box/Pizz Return A3)
    + FINALE_B2_BARS  # Sec 9: Bars 64-71 (Grand Finale Chorus B2)
    + FINALE_C2_BARS  # Sec 10: Bars 72-79 (Grand Finale Chorus C2)
    + OUTRO_BARS      # Sec 11: Bars 80-87 (Firefly Dusk Seamless Loop Bridge)
)
assert len(ALL_BARS) == BAR_COUNT

DRY_GAINS = {
    "oboe": 1.00, "flute": 0.98, "violin": 0.94, "piano": 1.00, "lute": 0.90,
    "mbox": 0.86, "pizz": 0.84, "strings": 0.76, "bass": 0.90, "drums": 0.88,
}
REVERB_WETS = {
    "oboe": 0.26, "flute": 0.28, "violin": 0.30, "piano": 0.23, "lute": 0.24,
    "mbox": 0.30, "pizz": 0.18, "strings": 0.27, "bass": 0.00, "drums": 0.10,
}


def render() -> tuple[np.ndarray, dict[str, np.ndarray]]:
    rng = np.random.default_rng(60104)
    kit = build_perc_kit(rng)

    piano = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)
    lute = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)
    mbox = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)
    pizz = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)
    strings = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)
    bass = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)
    drums = np.zeros((LOOP_FRAMES, 2), dtype=np.float64)

    for bar, (ch, br, bf, str_n, str_lvl, dm, crisp) in enumerate(ALL_BARS):
        b0 = bar * 4.0
        is_interlude = 40 <= bar < 48
        is_intro_outro = bar < 4 or bar >= 84

        if is_interlude:
            lute_pat = [(0.0, 0, 0.46), (1.0, 1, 0.38), (2.0, 2, 0.42), (3.0, 3, 0.40)]
            for off, idx, v in [(0.0, 0, 0.42), (0.5, 1, 0.34), (1.5, 2, 0.38), (2.5, 3, 0.36)]:
                sig = synth_piano(midi_note(ch[idx]) - 12, 2.8 * SECONDS_PER_BEAT, v, rng, warmth=0.76)
                add_mono_panned(piano, int(round((b0 + off) * SECONDS_PER_BEAT * SAMPLE_RATE)), sig, pan=-0.22 + 0.08 * idx, gain=0.84)
        elif is_intro_outro:
            lute_pat = [(0.0, 0, 0.50), (0.5, 1, 0.40), (1.0, 2, 0.44), (2.0, 3, 0.46), (3.0, 2, 0.40), (3.5, 1, 0.36)]
        else:
            lute_pat = [
                (0.0, 0, 0.58), (0.5, 1, 0.46), (1.0, 2, 0.52), (1.5, 3, 0.50),
                (2.0, 1, 0.46), (2.5, 2, 0.48), (3.0, 3, 0.52), (3.5, 2, 0.44),
            ]

        for off, idx, v in lute_pat:
            sig = synth_lute_harp(midi_note(ch[idx]), v, rng, crisp=crisp)
            add_mono_panned(lute, int(round((b0 + off) * SECONDS_PER_BEAT * SAMPLE_RATE)), sig, pan=-0.34 + 0.12 * idx)

        if not (bar < 4 or is_interlude or bar >= 84):
            pizz_scale = 0.78 if bar < 8 or 48 <= bar < 52 or bar >= 80 else (1.05 if 56 <= bar < 60 else 0.96)
            for off, idx, v in [(0.0, 0, 0.64), (1.0, 2, 0.54), (2.0, 1, 0.58), (2.5, 3, 0.48), (3.0, 2, 0.56)]:
                sig = synth_pizzicato(midi_note(ch[idx]), v * pizz_scale, rng)
                add_mono_panned(pizz, int(round((b0 + off) * SECONDS_PER_BEAT * SAMPLE_RATE)), sig, pan=0.28 - 0.10 * (idx % 2))

        if not (40 <= bar < 44):
            b_hi = br[:-1] + str(int(br[-1]) + 1)
            if dm in ("none", "shaker", "tiptoe"):
                b_scale = 0.62 if (is_interlude or is_intro_outro) else 0.74
                for off, db, bn, bv in [(0.0, 1.9, br, b_scale), (2.0, 1.8, bf, b_scale * 0.85)]:
                    add_mono_panned(bass, int(round((b0 + off) * SECONDS_PER_BEAT * SAMPLE_RATE)), synth_bass(midi_note(bn), db * SECONDS_PER_BEAT, bv, soft=True), 0.0)
            else:
                for off, db, bn, bv in [(0.0, 1.3, br, 0.80), (1.5, 0.45, bf, 0.64), (2.0, 1.1, b_hi, 0.72), (3.0, 0.45, bf, 0.62), (3.5, 0.45, br, 0.64)]:
                    add_mono_panned(bass, int(round((b0 + off) * SECONDS_PER_BEAT * SAMPLE_RATE)), synth_bass(midi_note(bn), db * SECONDS_PER_BEAT, bv, soft=False), 0.0)

        def dh(off: float, kname: str, pan: float, g: float) -> None:
            add_mono_panned(drums, int(round((b0 + off) * SECONDS_PER_BEAT * SAMPLE_RATE)), kit[kname], pan=pan, gain=g)

        if dm != "none":
            sh_scale = 0.58 if dm == "shaker" else (0.74 if dm == "tiptoe" else 1.0)
            for i in range(8):
                dh(i * 0.5, "shaker", 0.25 if i % 2 == 0 else -0.25, (0.60 if i % 2 == 0 else 0.30) * sh_scale)
        if dm in ("light", "groovy"):
            dh(0.0, "kick", 0.0, 0.72 if dm == "light" else 0.88)
            dh(2.5, "kick", 0.0, 0.54 if dm == "light" else 0.68)
            dh(1.0, "rim", 0.15, 0.55 if dm == "light" else 0.74)
            dh(3.0, "rim", 0.15, 0.68 if dm == "light" else 0.82)

        if bar in (0, 8, 16, 24, 32, 48, 56, 64, 72, 80):
            dh(0.0, "triangle", -0.35, 0.90)
        if bar in (7, 15, 23, 55, 63):
            place_harp_sweep(lute, b0 + 2.6, ["E4", "G#4", "B4", "D5", "E5", "G#5", "B5"], rng, step_ms=36.0, vel=0.58, crisp=0.65)
        elif bar == 47:
            place_harp_sweep(lute, b0 + 2.5, ["E4", "G#4", "B4", "D5", "E5", "G#5"], rng, step_ms=44.0, vel=0.48, crisp=0.45)

        if str_lvl > 0.0:
            s_ch = synth_strings_pad(
                [midi_note(x) for x in str_n],
                3.9 * SECONDS_PER_BEAT,
                rng,
                level=str_lvl,
                attack_sec=0.75 if is_interlude else 0.45,
                cutoff_hz=1650.0 if is_interlude else 2050.0,
            )
            add_circular(strings, int(round(b0 * SECONDS_PER_BEAT * SAMPLE_RATE)), s_ch)

    oboe_events: list[NoteEvent] = []
    flute_events: list[NoteEvent] = []
    violin_events: list[NoteEvent] = []

    place_mbox_events(mbox, INTRO_MBOX, rng, pan=-0.16, gain=0.90)
    place_piano_events(piano, [(b, d, n, v * 0.78) for (b, d, n, v) in INTRO_MBOX if (b % 4.0) == 0.0], rng, warmth=0.62, gain=0.82)

    a1 = shift_events(THEME_A1, 32.0)
    oboe_events.extend(a1)
    place_mbox_events(mbox, a1, rng, pan=-0.20, gain=0.88)
    place_piano_events(piano, a1, rng, warmth=0.45, gain=0.88, pan_bias=0.05)

    a2_fl = shift_events(THEME_A2_FLUTE, 64.0)
    flute_events.extend(a2_fl)
    oboe_events.extend(shift_events(THEME_A2_OBOE_HARMONY, 64.0))
    place_piano_events(piano, a2_fl, rng, warmth=0.45, gain=0.82, pan_bias=-0.05)
    place_mbox_events(mbox, [(b, d, n, v * 0.76) for (b, d, n, v) in a2_fl if (b % 2.0) == 0.0], rng, pan=0.24, gain=0.78)

    cb1 = shift_events(CHORUS_B, 96.0)
    flute_events.extend(cb1)
    place_piano_events(piano, cb1, rng, warmth=0.42, gain=0.96, pan_bias=-0.06)
    place_mbox_events(mbox, [(b, d, n, v * 0.72) for (b, d, n, v) in cb1 if (b % 4.0) in (0.0, 2.0)], rng, pan=0.30, gain=0.72, octave_shift=1)

    cc1 = shift_events(CHORUS_C1, 128.0)
    flute_events.extend(cc1)
    place_piano_events(piano, cc1, rng, warmth=0.42, gain=0.96, pan_bias=-0.06)
    place_mbox_events(mbox, [(b, d, n, v * 0.72) for (b, d, n, v) in cc1 if (b % 4.0) in (0.0, 2.0)], rng, pan=0.30, gain=0.72, octave_shift=1)

    inter = shift_events(INTERLUDE_PIANO, 160.0)
    place_piano_events(piano, inter, rng, warmth=0.74, gain=1.14, pan_bias=0.04)
    place_mbox_events(mbox, [(b, d, n, v * 0.74) for (b, d, n, v) in inter if (b % 4.0) in (0.0, 2.0)], rng, pan=-0.24, gain=0.76)

    br_v = shift_events(BRIDGE_VIOLIN, 192.0)
    violin_events.extend(br_v)
    flute_events.extend([(b, d, n, v * 0.72) for (b, d, n, v) in br_v if b >= 208.0])
    place_piano_events(piano, br_v, rng, warmth=0.52, gain=0.80, pan_bias=-0.06)

    a3 = shift_events(THEME_A1, 224.0)
    place_mbox_events(mbox, a3, rng, pan=-0.16, gain=0.96)
    place_piano_events(piano, a3, rng, warmth=0.46, gain=0.86, pan_bias=0.06)
    oboe_events.extend([ev for ev in a3 if ev[0] >= 240.0])
    flute_events.extend([(b, d, n, v * 0.76) for (b, d, n, v) in a3 if b >= 240.0])

    cb2 = shift_events(CHORUS_B, 256.0, vel_scale=1.02)
    flute_events.extend(cb2)
    violin_events.extend([(b, d, n, v * 0.80) for (b, d, n, v) in cb2])
    oboe_events.extend(shift_events(FINALE_OBOE_COUNTER, 256.0))
    place_piano_events(piano, cb2, rng, warmth=0.40, gain=0.98, pan_bias=-0.06)
    place_mbox_events(mbox, [(b, d, n, v * 0.74) for (b, d, n, v) in cb2 if (b % 4.0) in (0.0, 2.0)], rng, pan=0.32, gain=0.74, octave_shift=1)

    cc2 = shift_events(CHORUS_C2, 288.0)
    flute_events.extend(cc2)
    violin_events.extend([(b, d, n, v * 0.76) for (b, d, n, v) in cc2 if b < 312.0])
    place_piano_events(piano, cc2, rng, warmth=0.42, gain=0.98, pan_bias=-0.06)
    place_mbox_events(mbox, [(b, d, n, v * 0.72) for (b, d, n, v) in cc2 if (b % 4.0) in (0.0, 2.0)], rng, pan=0.30, gain=0.72, octave_shift=1)

    out_ob = shift_events(OUTRO_OBOE, 320.0)
    out_mb = shift_events(OUTRO_MBOX, 320.0)
    oboe_events.extend(out_ob)
    place_piano_events(piano, out_ob, rng, warmth=0.58, gain=0.84, pan_bias=-0.04)
    place_mbox_events(mbox, out_mb, rng, pan=-0.16, gain=0.90)
    place_piano_events(piano, [(b, d, n, v * 0.76) for (b, d, n, v) in out_mb if (b % 4.0) == 0.0], rng, warmth=0.62, gain=0.82)

    oboe = synth_solo_phrase(oboe_events, LOOP_FRAMES, rng, kind="oboe", pan=0.10, gain=0.95)
    flute = synth_solo_phrase(flute_events, LOOP_FRAMES, rng, kind="flute", pan=0.14, gain=1.00)
    violin = synth_solo_phrase(violin_events, LOOP_FRAMES, rng, kind="violin", pan=-0.16, gain=0.92)

    mbox_echo = mbox + circular_ping_pong_delay(
        mbox, int(round(0.75 * SECONDS_PER_BEAT * SAMPLE_RATE)), feedback=0.28, wet=0.18, lpf_hz=2800.0
    )

    raw_stems = {
        "oboe": oboe,
        "flute": flute,
        "violin": violin,
        "piano": piano,
        "lute": lute,
        "mbox": mbox_echo,
        "pizz": pizz,
        "strings": strings,
        "bass": bass,
        "drums": drums,
    }

    # Exploit linearity of convolution: sum weighted dry and reverb-send buses once
    stems = {name: sig * DRY_GAINS[name] for name, sig in raw_stems.items()}
    dry_bus = sum(stems.values())
    reverb_send = sum(
        sig * (DRY_GAINS[name] * REVERB_WETS[name])
        for name, sig in raw_stems.items()
        if REVERB_WETS[name] > 0.0
    )
    ir = build_reverb_ir(rt60_low=2.25, rt60_high=1.20, seed=64)
    wet_bus = convolve_reverb_bus(reverb_send, ir)

    mix = master_loop(dry_bus + wet_bus)
    audio = np.concatenate((mix[-CODEC_PREROLL_FRAMES:], mix), axis=0)
    return audio, stems


def rms_db(values: np.ndarray) -> float:
    rms = math.sqrt(float(np.mean(np.square(values, dtype=np.float64))))
    return 20.0 * math.log10(max(rms, 1e-12))


def write_pcm24(path: Path, stereo: np.ndarray) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    integer = np.rint(np.clip(stereo, -1.0, 1.0).reshape(-1) * 8_388_607.0).astype(np.int32)
    packed = np.empty((integer.size, 3), dtype=np.uint8)
    packed[:, 0] = integer & 0xFF
    packed[:, 1] = (integer >> 8) & 0xFF
    packed[:, 2] = (integer >> 16) & 0xFF
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(2)
        handle.setsampwidth(3)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(packed.tobytes())


def main() -> None:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("output", type=Path, help="24-bit stereo WAV destination")
    parser.add_argument("--stems", action="store_true", help="print pre-master channel levels")
    args = parser.parse_args()

    audio, stems = render()
    write_pcm24(args.output, audio)
    if args.stems:
        for name, stem in stems.items():
            print(f"  {name:>8}: {rms_db(stem):6.1f} dBFS RMS")
    loop = audio[CODEC_PREROLL_FRAMES:]
    peak_db = 20.0 * math.log10(max(float(np.max(np.abs(audio))), 1e-9))
    seam_jump = float(np.max(np.abs(loop[0] - loop[-1])))
    print(
        f"Rendered {TITLE}: {DURATION_SECONDS:.6f}s file / {LOOP_SECONDS:.6f}s loop / "
        f"{FRAME_COUNT} frames, {BAR_COUNT} bars at {BPM:g} BPM, "
        f"{integrated_loudness(loop):.1f} LUFS (peak {peak_db:.2f} dBFS, seam {seam_jump:.5f}) -> {args.output}"
    )


if __name__ == "__main__":
    main()

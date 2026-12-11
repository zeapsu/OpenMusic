use std::f64::consts::TAU;

use crate::abc::{MAX_DURATION_SECS, Score, chord_root};

pub const SAMPLE_RATE: u32 = 48_000;
pub const WAVEFORM_BINS: usize = 128;

pub struct RenderedAudio {
    pub wav: Vec<u8>,
    pub waveform: Vec<f32>,
    pub duration_secs: f64,
}

pub fn render_wav(score: &Score) -> RenderedAudio {
    let frames =
        (score.duration_secs.clamp(0.0, MAX_DURATION_SECS) * f64::from(SAMPLE_RATE)).round() as u32;
    let data_bytes = frames * 4;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 4).to_le_bytes());
    wav.extend_from_slice(&4u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());

    let mut waveform = vec![0.0f32; WAVEFORM_BINS];
    let mut notes = score.notes.iter().peekable();
    let mut chords = score.chord_changes.iter().peekable();
    let mut active_notes: Vec<(f64, f64, f64, Vec<f64>)> = vec![];
    let mut pad = vec![];
    let mut bass = 0.0;
    let mut chord_start = 0.0;
    let beat_duration = 60.0 / f64::from(score.bpm.max(1));
    for frame in 0..frames {
        let time = f64::from(frame) / f64::from(SAMPLE_RATE);
        while notes.peek().is_some_and(|note| note.start_secs <= time) {
            if let Some(note) = notes.next()
                && !note.pitches.is_empty()
                && note.duration_secs > 0.0
            {
                let freqs: Vec<f64> = note.pitches.iter().take(8).map(|&p| frequency(p)).collect();
                active_notes.push((
                    note.start_secs + note.duration_secs,
                    note.start_secs,
                    note.duration_secs,
                    freqs,
                ));
                if active_notes.len() > 16 {
                    active_notes.remove(0);
                }
            }
        }
        active_notes.retain(|(end, _, _, _)| *end > time);
        while chords.peek().is_some_and(|chord| chord.start_secs <= time) {
            if let Some(chord) = chords.next() {
                (pad, bass) = chord_voicing(&chord.symbol);
                chord_start = chord.start_secs;
            }
        }
        let mut melody = 0.0;
        for &(_, note_start, note_duration, ref freqs) in &active_notes {
            let note_time = time - note_start;
            let attack = (note_duration * 0.18).clamp(0.00001, 0.022);
            let release = (note_duration * 0.23).clamp(0.00001, 0.11);
            let envelope = (note_time / attack).clamp(0.0, 1.0)
                * (0.70 + 0.30 * (-(note_time - attack).max(0.0) * 8.0).exp())
                * ((note_duration - note_time) / release).clamp(0.0, 1.0);
            let vibrato = 0.18 * (TAU * 5.1 * note_time).sin();
            let lead_signal: f64 = freqs
                .iter()
                .map(|freq| {
                    let phase = TAU * freq * note_time + vibrato;
                    phase.sin() + 0.22 * (phase * 2.0).sin() + 0.07 * (phase * 3.0).sin()
                })
                .sum();
            melody += 0.31 * envelope * lead_signal / freqs.len().max(1) as f64;
        }
        melody /= active_notes.len().max(1) as f64;
        let chord_time = time - chord_start;
        let chord_envelope = (chord_time / 0.07).min(1.0);
        let beat_time = time % beat_duration;
        let bass_signal = if bass > 0.0 {
            let phase = TAU * bass * time;
            (phase.sin() + 0.15 * (phase * 2.0).sin()) * (0.06 + 0.075 * (-beat_time * 5.0).exp())
        } else {
            0.0
        };
        let pulse = 0.047 * (TAU * 54.0 * beat_time).sin() * (-beat_time * 34.0).exp();
        let fade = ((score.duration_secs - time) / 0.06).clamp(0.0, 1.0);
        let bin = frame as usize * WAVEFORM_BINS / frames as usize;
        for (channel, pan) in [-1.0, 1.0].into_iter().enumerate() {
            let mut harmony = 0.0;
            for (index, freq) in pad.iter().enumerate() {
                let detune = 1.0 + pan * (0.0015 + index as f64 * 0.0004);
                let phase = TAU * freq * detune * time;
                let balance = if (index + channel) % 2 == 0 {
                    1.0
                } else {
                    0.69
                };
                harmony += balance * (phase.sin() + 0.12 * (phase * 2.0).sin());
            }
            let sample = ((melody * (1.0 + pan * 0.08)
                + bass_signal
                + pulse
                + 0.077 * chord_envelope * harmony)
                * fade)
                .tanh();
            let pcm = (sample * f64::from(i16::MAX)).round() as i16;
            wav.extend_from_slice(&pcm.to_le_bytes());
            waveform[bin] = waveform[bin].max(f32::from(pcm).abs() / 32768.0);
        }
    }
    RenderedAudio {
        wav,
        waveform,
        duration_secs: f64::from(frames) / f64::from(SAMPLE_RATE),
    }
}

fn frequency(pitch: u8) -> f64 {
    440.0 * 2.0f64.powf((f64::from(pitch) - 69.0) / 12.0)
}

fn chord_voicing(symbol: &str) -> (Vec<f64>, f64) {
    let Some((root, suffix)) = chord_root(symbol) else {
        return (vec![], 0.0);
    };
    let (quality, bass) = suffix
        .split_once('/')
        .map_or((suffix, root), |(quality, bass)| {
            (quality, chord_root(bass).map_or(root, |(pitch, _)| pitch))
        });
    let diminished = quality.contains("dim") || quality.contains('°');
    let minor = (quality.starts_with('m') && !quality.starts_with("maj")) || diminished;
    let third = if quality.contains("sus2") {
        2
    } else if quality.contains("sus") {
        5
    } else if minor {
        3
    } else {
        4
    };
    let fifth = if diminished {
        6
    } else if quality.contains("aug") || quality.contains('+') {
        8
    } else {
        7
    };
    let mut pitches = vec![0, third, fifth];
    if quality.contains('7') || quality.contains('9') {
        pitches.push(if quality.contains("maj") || quality.contains("M7") {
            11
        } else if diminished {
            9
        } else {
            10
        });
    } else if quality.contains('6') {
        pitches.push(9);
    }
    if quality.contains('9') {
        pitches.push(14);
    }
    let pad = pitches
        .into_iter()
        .map(|interval| frequency(48 + root + interval))
        .collect();
    (pad, frequency(36 + bass))
}

/// Extract normalized per-bin peaks from 48 kHz stereo PCM or IEEE-float RIFF/WAVE.
pub fn waveform_from_wav(wav: &[u8]) -> Option<Vec<f32>> {
    if wav.get(..4)? != b"RIFF" || wav.get(8..12)? != b"WAVE" {
        return None;
    }
    let riff_size = u32::from_le_bytes(wav.get(4..8)?.try_into().ok()?) as usize;
    let mut format = None;
    let mut data = None;
    let mut chunks = wav.get(12..riff_size.checked_add(8)?)?;
    while chunks.len() >= 8 {
        let len = u32::from_le_bytes(chunks.get(4..8)?.try_into().ok()?) as usize;
        let end = len.checked_add(8)?;
        let body = chunks.get(8..end)?;
        match chunks.get(..4)? {
            b"fmt " => {
                let format_code = u16::from_le_bytes(body.get(..2)?.try_into().ok()?);
                let channels = u16::from_le_bytes(body.get(2..4)?.try_into().ok()?) as usize;
                let sample_rate = u32::from_le_bytes(body.get(4..8)?.try_into().ok()?);
                let frame_size = u16::from_le_bytes(body.get(12..14)?.try_into().ok()?) as usize;
                let bits = u16::from_le_bytes(body.get(14..16)?.try_into().ok()?);
                if sample_rate != SAMPLE_RATE
                    || channels != 2
                    || frame_size != channels * usize::from(bits / 8)
                {
                    return None;
                }
                format = Some((format_code, frame_size, bits));
            }
            b"data" => data = Some(body),
            _ => {}
        }
        if format.is_some() && data.is_some() {
            break;
        }
        chunks = chunks.get(end.checked_add(len % 2)?..)?;
    }
    let (format, frame_size, bits) = format?;
    let data = data?;
    if !matches!((format, bits), (1, 8 | 16 | 24 | 32) | (3, 32)) {
        return None;
    }
    let bytes = usize::from(bits / 8);
    let count = data.len() / frame_size;
    if count == 0 || !data.len().is_multiple_of(frame_size) {
        return None;
    }
    let mut peaks = vec![0.0f32; WAVEFORM_BINS];
    for (index, frame) in data.chunks_exact(frame_size).enumerate() {
        let bin = index * WAVEFORM_BINS / count;
        for sample in frame.chunks_exact(bytes) {
            let sample = match (format, bits) {
                (1, 8) => (f32::from(sample[0]) - 128.0) / 128.0,
                (1, 16) => f32::from(i16::from_le_bytes(sample.try_into().ok()?)) / 32768.0,
                (1, 24) => {
                    i32::from_le_bytes([0, sample[0], sample[1], sample[2]]) as f32 / 2147483648.0
                }
                (1, 32) => i32::from_le_bytes(sample.try_into().ok()?) as f32 / 2147483648.0,
                (3, 32) => f32::from_le_bytes(sample.try_into().ok()?),
                _ => return None,
            };
            if sample.is_finite() {
                peaks[bin] = peaks[bin].max(sample.abs().min(1.0));
            }
        }
    }
    Some(peaks)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::abc::parse_abc;

    #[test]
    fn renders_stereo_pcm_with_valid_lengths_and_peaks() {
        let audio = render_wav(&parse_abc("Q:120\nK:C\n\"Am7\" A2 c2 e2 z2 |").unwrap());
        let wav = &audio.wav;
        assert_eq!(audio.duration_secs, 2.0);
        assert_eq!(wav.len(), 44 + 2 * 48_000 * 4);
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(
            u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize,
            wav.len() - 8
        );
        assert_eq!(&wav[8..16], b"WAVEfmt ");
        assert_eq!(u16::from_le_bytes(wav[22..24].try_into().unwrap()), 2);
        assert_eq!(u32::from_le_bytes(wav[24..28].try_into().unwrap()), 48_000);
        assert_eq!(u16::from_le_bytes(wav[34..36].try_into().unwrap()), 16);
        assert_eq!(&wav[36..40], b"data");
        assert_eq!(
            u32::from_le_bytes(wav[40..44].try_into().unwrap()) as usize,
            wav.len() - 44
        );
        assert!(
            wav[44..]
                .as_chunks::<4>()
                .0
                .iter()
                .any(|frame| frame[..2] != frame[2..])
        );
        assert_eq!(audio.waveform.len(), 128);
        assert!(audio.waveform.iter().any(|&peak| peak > 0.2));
        assert!(audio.waveform.iter().all(|peak| (0.0..1.0).contains(peak)));
        assert_eq!(waveform_from_wav(wav).unwrap(), audio.waveform);
        assert_eq!(waveform_from_wav(&wav[..100]), None);
        let mut invalid = wav.clone();
        invalid[24..28].copy_from_slice(&44_100u32.to_le_bytes());
        assert_eq!(waveform_from_wav(&invalid), None);
    }
}

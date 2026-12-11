use std::collections::HashSet;

use crate::{
    CotMode,
    abc::{MAX_BPM, MIN_BPM, chord_root, is_valid_key_signature, parse_abc},
};

const CHROMATIC: [&str; 12] = [
    "C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B",
];

const KEY_CANDIDATES: [&[&str]; 12] = [
    &["C", "B#"],
    &["C#", "Db"],
    &["D"],
    &["Eb", "D#"],
    &["E", "Fb"],
    &["F", "E#"],
    &["F#", "Gb"],
    &["G"],
    &["Ab", "G#"],
    &["A"],
    &["Bb", "A#"],
    &["B", "Cb"],
];

pub fn plan_abc(title: &str, style: &str, lyrics: &str, cot: CotMode, seed: u64) -> String {
    plan_abc_for_duration(title, style, lyrics, cot, seed, 16.0)
}

pub fn plan_abc_for_duration(
    title: &str,
    style: &str,
    lyrics: &str,
    cot: CotMode,
    seed: u64,
    duration_secs: f64,
) -> String {
    let genre = style.to_ascii_lowercase();
    let (default_bpm, key, chords, melody, rhythm, tonic) = if genre.contains("jazz") {
        (
            104,
            "F",
            ["Gm7", "C7", "Fmaj7", "Dm7"],
            [67, 69, 70, 72, 74, 76, 77],
            [3, 1, 2, 1, 1],
            5,
        )
    } else if genre.contains("funk") || genre.contains("disco") {
        (
            116,
            "Dm",
            ["Dm7", "G7", "Dm7", "A7"],
            [62, 65, 67, 69, 72, 74, 77],
            [1, 2, 1, 3, 1],
            2,
        )
    } else if genre.contains("metal") {
        (
            152,
            "Em",
            ["Em", "C", "D", "Em"],
            [64, 67, 69, 71, 72, 74, 76],
            [1, 1, 2, 2, 2],
            4,
        )
    } else if ["lofi", "lo-fi", "lo fi"]
        .iter()
        .any(|keyword| genre.contains(keyword))
    {
        (
            76,
            "Am",
            ["Am7", "Fmaj7", "Cmaj7", "Em7"],
            [60, 62, 64, 67, 69, 72, 76],
            [2, 1, 1, 2, 2],
            9,
        )
    } else {
        (
            92,
            "C",
            ["C", "Am", "F", "G"],
            [60, 62, 64, 65, 67, 69, 72],
            [2, 2, 1, 1, 2],
            0,
        )
    };
    let bpm = match tempo_spec_from_text(style) {
        Some(TempoSpec::Absolute(value)) => value.clamp(MIN_BPM, MAX_BPM),
        Some(TempoSpec::Relative(delta)) => apply_delta(default_bpm, delta),
        None => default_bpm,
    };
    let title: String = title
        .chars()
        .filter(|c| !c.is_control() && *c != '%')
        .take(200)
        .collect();
    let bars = (duration_secs.clamp(4.0, 300.0) * f64::from(bpm) / 240.0)
        .round()
        .min((300.0 * f64::from(bpm) / 240.0).floor()) as usize;
    let mut abc = format!("X:1\nT:{title}\nM:4/4\nL:1/8\nQ:1/4={bpm}\nK:{key}\n");
    let mut random = lyrics.bytes().fold(seed, |acc, byte| {
        acc.wrapping_mul(1099511628211) ^ u64::from(byte)
    });
    let mut motif = [0; 5];
    for index in &mut motif {
        random = random
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        *index = (random >> 32) as usize % melody.len();
    }
    for bar in 0..bars.max(1) {
        if cot != CotMode::Melody {
            let chord = chords[bar % chords.len()];
            abc.push_str(&format!("\"{chord}\""));
        }
        if bar == 0 || bar % 4 == 2 {
            motif.rotate_left(1);
        }
        for (beat, &length) in rhythm.iter().enumerate() {
            let mut index = (motif[beat] + bar % 4) % melody.len();
            if beat == 4 && (bar % 4 == 3 || bar + 1 == bars) {
                index = melody
                    .iter()
                    .position(|pitch| pitch % 12 == tonic)
                    .unwrap_or(0);
            }
            let note = if beat == 3 && bar % 4 == 1 {
                "z".into()
            } else {
                abc_pitch(melody[index])
            };
            abc.push_str(&format!("{note}{length} "));
        }
        abc.push_str(if bar % 4 == 3 { "|\n" } else { "| " });
    }
    abc
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TempoSpec {
    Absolute(u32),
    Relative(i32),
}

fn apply_delta(current: u32, delta: i32) -> u32 {
    (i32::try_from(current).unwrap_or(120).saturating_add(delta))
        .clamp(MIN_BPM as i32, MAX_BPM as i32) as u32
}

fn parse_signed_or_unsigned_token(token: &str) -> Option<TempoSpec> {
    if token.is_empty() {
        return None;
    }
    if let Some(rest) = token.strip_prefix('+') {
        return rest
            .parse::<i32>()
            .ok()
            .filter(|&v| v > 0)
            .map(TempoSpec::Relative);
    }
    if let Some(rest) = token.strip_prefix('-') {
        return rest
            .parse::<i32>()
            .ok()
            .filter(|&v| v > 0)
            .map(|v| TempoSpec::Relative(-v));
    }
    token.parse::<u32>().ok().map(TempoSpec::Absolute)
}

fn tempo_spec_from_text(input: &str) -> Option<TempoSpec> {
    let lower = input.to_ascii_lowercase();
    lower.match_indices("bpm").find_map(|(index, _)| {
        let before = lower[..index].trim_end();
        let after = lower[index + 3..]
            .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, ':' | '='));
        // UTF-8-safe extraction of trailing ASCII digits before "bpm".
        let digits_start = before.trim_end_matches(|c: char| c.is_ascii_digit()).len();
        let token_before = if digits_start < before.len() {
            let prefix = &before[..digits_start];
            let has_relative_sign = prefix.ends_with(['+', '-']) && {
                let before_sign = &prefix[..prefix.len() - 1];
                before_sign
                    .chars()
                    .next_back()
                    .is_none_or(|ch| !ch.is_alphanumeric())
            };
            if has_relative_sign {
                &before[digits_start - 1..]
            } else {
                &before[digits_start..]
            }
        } else {
            ""
        };
        let token_after = {
            let mut end = 0;
            let bytes = after.as_bytes();
            if bytes.first().is_some_and(|b| matches!(b, b'+' | b'-')) {
                end = 1;
            }
            while end < bytes.len() && bytes[end].is_ascii_digit() {
                end += 1;
            }
            &after[..end]
        };
        [token_before, token_after]
            .into_iter()
            .find_map(parse_signed_or_unsigned_token)
    })
}

fn abc_pitch(pitch: u8) -> String {
    let (accidental, letter) = [
        ('=', 'C'),
        ('^', 'C'),
        ('=', 'D'),
        ('_', 'E'),
        ('=', 'E'),
        ('=', 'F'),
        ('^', 'F'),
        ('=', 'G'),
        ('_', 'A'),
        ('=', 'A'),
        ('_', 'B'),
        ('=', 'B'),
    ][usize::from(pitch % 12)];
    let octave = i16::from(pitch / 12) - 1;
    let letter = if octave >= 5 {
        letter.to_ascii_lowercase()
    } else {
        letter
    };
    let marks = if octave >= 5 {
        "'".repeat((octave - 5) as usize)
    } else {
        ",".repeat((4 - octave) as usize)
    };
    format!("{accidental}{letter}{marks}")
}

pub fn apply_edit_instruction(abc: &str, instruction: &str) -> Result<String, String> {
    let score = parse_abc(abc)?;
    let lower = instruction.to_ascii_lowercase();
    let words: Vec<_> = lower
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '.' | ';' | ':'))
        .filter(|word| !word.is_empty())
        .collect();
    let shift = words
        .iter()
        .position(|word| *word == "transpose")
        .and_then(|index| words.get(index + 1..))
        .and_then(|tail| tail.iter().find(|word| word.starts_with(['+', '-'])))
        .map(|word| {
            word.parse::<i16>()
                .ok()
                .filter(|value| (-48..=48).contains(value))
                .ok_or("Transpose must be within -48..=48 semitones")
        })
        .transpose()?
        .unwrap_or(0);
    let explicit_mode = words.iter().rev().find_map(|word| match *word {
        "minor" => Some(true),
        "major" => Some(false),
        _ => None,
    });
    let new_minor = explicit_mode.unwrap_or(score.minor);
    let mode_changed = explicit_mode.is_some_and(|target| target != score.minor);
    let tonally_shift = |pitch: u8| {
        if !mode_changed {
            return 0;
        }
        let degree = (12 + pitch % 12 - score.tonic) % 12;
        match (score.minor, new_minor, degree) {
            (false, true, 4 | 9 | 11) => -1,
            (true, false, 3 | 8 | 10) => 1,
            _ => 0,
        }
    };
    let mut edits = vec![];
    let mut seen_spans = HashSet::new();
    if shift != 0 || mode_changed {
        for note in &score.notes {
            for (&pitch, span) in note.pitches.iter().zip(&note.pitch_spans) {
                let shifted = i16::from(pitch) + shift + tonally_shift(pitch);
                if !(0..=127).contains(&shifted) {
                    return Err("Transposition moves a note outside MIDI range".into());
                }
                if seen_spans.insert((span.start, span.end)) {
                    edits.push((span.clone(), abc_pitch(shifted as u8)));
                }
            }
        }
    }
    let jazz = words.iter().any(|word| matches!(*word, "jazz" | "jazzy"));
    for chord in &score.chord_changes {
        let Some(span) = &chord.span else {
            continue;
        };
        let Some((root, suffix)) = chord_root(&chord.symbol) else {
            continue;
        };
        let (quality, bass) = suffix
            .split_once('/')
            .map_or((suffix, None), |(quality, bass)| (quality, Some(bass)));
        let quality = match (mode_changed && root == score.tonic, new_minor, quality) {
            (true, true, "" | "maj") => "m",
            (true, true, "maj7") => "m7",
            (true, false, "m" | "min") => "",
            (true, false, "m7" | "min7") => "maj7",
            _ => quality,
        };
        let quality = match (jazz, quality) {
            (true, "" | "maj") => "maj7",
            (true, "m" | "min") => "m7",
            (true, "dim") => "dim7",
            _ => quality,
        };
        if (shift != 0 || mode_changed || jazz) && seen_spans.insert((span.start, span.end)) {
            let new_root = (i16::from(root) + shift + tonally_shift(root)).rem_euclid(12) as usize;
            let mut symbol = format!("{}{quality}", CHROMATIC[new_root]);
            if let Some(bass) = bass {
                symbol.push('/');
                if let Some((pitch, "")) = chord_root(bass) {
                    let new_bass =
                        (i16::from(pitch) + shift + tonally_shift(pitch)).rem_euclid(12) as usize;
                    symbol.push_str(CHROMATIC[new_bass]);
                } else {
                    symbol.push_str(bass);
                }
            }
            edits.push((span.clone(), symbol));
        }
    }
    edits.sort_unstable_by_key(|(span, _)| std::cmp::Reverse(span.start));
    let mut edited = abc.to_string();
    for (span, replacement) in edits {
        edited.replace_range(span, &replacement);
    }
    let tempo_spec = tempo_spec_from_text(instruction).or_else(|| {
        words
            .iter()
            .position(|word| *word == "tempo")
            .and_then(|position| {
                words[position + 1..]
                    .iter()
                    .take(2)
                    .find_map(|word| parse_signed_or_unsigned_token(word))
            })
    });
    let bpm = match tempo_spec {
        Some(TempoSpec::Absolute(value)) => value,
        Some(TempoSpec::Relative(delta)) => apply_delta(score.bpm, delta),
        None => score.bpm,
    };
    let bpm = if lower.contains("double-time") || lower.contains("double time") {
        bpm.saturating_mul(2)
    } else if lower.contains("half-time") || lower.contains("half time") {
        bpm / 2
    } else {
        bpm
    }
    .clamp(MIN_BPM, MAX_BPM);
    if bpm != score.bpm {
        edited = replace_header(&edited, "Q:", &format!("1/4={bpm}"));
    }
    if shift != 0 || mode_changed {
        let index = (i16::from(score.tonic) + shift).rem_euclid(12) as usize;
        let suffix = match explicit_mode {
            Some(true) => "m",
            Some(false) => "",
            None => score.mode_suffix.as_str(),
        };
        let preferred_default = if suffix == "m" {
            [
                "C", "C#", "D", "Eb", "E", "F", "F#", "G", "G#", "A", "Bb", "B",
            ][index]
        } else {
            CHROMATIC[index]
        };
        let chosen_key = std::iter::once(preferred_default)
            .chain(KEY_CANDIDATES[index].iter().copied())
            .map(|root_name| format!("{root_name}{suffix}"))
            .find(|candidate| is_valid_key_signature(candidate))
            .ok_or_else(|| format!("No valid key signature for transposed mode {suffix:?}"))?;
        edited = replace_header(&edited, "K:", &chosen_key);
    }
    parse_abc(&edited)?;
    Ok(edited)
}

fn replace_header(abc: &str, field: &str, value: &str) -> String {
    let mut replaced = false;
    let mut result = String::new();
    for line in abc.split_inclusive('\n') {
        if line.trim_start().starts_with(field) {
            result.push_str(&format!("{field}{value}\n"));
            replaced = true;
        } else {
            result.push_str(line);
        }
    }
    if !replaced {
        result.insert_str(0, &format!("{field}{value}\n"));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plans_seeded_motifs_for_each_genre_and_cot() {
        for style in [
            "Jazz BPM:110",
            "Funk 110BPM",
            "Metal, 110 BPM",
            "Pop 110 bpm",
            "Lo-fi 110bpm",
        ] {
            let abc = plan_abc("Café", style, "Lyrics", CotMode::Full, 42);
            assert_eq!(abc, plan_abc("Café", style, "Lyrics", CotMode::Full, 42));
            assert_ne!(abc, plan_abc("Café", style, "Lyrics", CotMode::Full, 43));
            let score = parse_abc(&abc).unwrap();
            assert_eq!(score.bpm, 110);
            assert!(score.notes.len() > 20);
            assert!((score.duration_secs - 16.0).abs() <= 120.0 / 110.0);
            assert!(!score.chord_changes.is_empty());
        }
        assert!(
            parse_abc(&plan_abc("Melody", "pop", "words", CotMode::Melody, 1))
                .unwrap()
                .chord_changes
                .is_empty()
        );
        assert!(
            parse_abc(&plan_abc_for_duration(
                "Max",
                "400 bpm",
                "words",
                CotMode::Full,
                1,
                300.0
            ))
            .is_ok()
        );
    }

    #[test]
    fn edits_chord_roots_bass_pitches_and_tempo() {
        let abc = "X:1\nT:Été\nM:4/4\nL:1/8\nQ:96\nK:C\n   \"C/E\" C E G c | \"Am\" A2 c2 |";
        let edited = apply_edit_instruction(abc, "transpose +2, jazz and half-time").unwrap();
        let score = parse_abc(&edited).unwrap();
        assert_eq!(score.key, "D");
        assert_eq!(score.bpm, 48);
        assert_eq!(score.chords(), ["Dmaj7/F#", "Bm7"]);
        assert_eq!(score.notes[1].pitches, [66]);
        assert_eq!(score.notes[3].pitches, [74]);
        assert!(
            apply_edit_instruction(&edited, "transpose -2")
                .unwrap()
                .contains("\"Cmaj7/E\"")
        );
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "tempo to 130").unwrap())
                .unwrap()
                .bpm,
            130
        );
        assert!(apply_edit_instruction(abc, "transpose +120").is_err());
    }

    #[test]
    fn applies_signed_relative_tempo_deltas() {
        let abc = "X:1\nM:4/4\nL:1/8\nQ:1/4=92\nK:C\nC2 E2 G2 c2 |";
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "Faster +16 BPM").unwrap())
                .unwrap()
                .bpm,
            108
        );
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "Slower -12 BPM").unwrap())
                .unwrap()
                .bpm,
            80
        );
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "tempo +10").unwrap())
                .unwrap()
                .bpm,
            102
        );
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "120 BPM").unwrap())
                .unwrap()
                .bpm,
            120
        );
    }

    #[test]
    fn handles_non_ascii_and_hyphenated_tempo_ranges() {
        let abc = "X:1\nM:4/4\nL:1/8\nQ:1/4=92\nK:C\nC2 E2 G2 c2 |";
        // Non-ASCII characters adjacent to BPM must never panic.
        assert_eq!(
            parse_abc(&plan_abc(
                "Test",
                "pop, 90–100 BPM",
                "words",
                CotMode::Full,
                1
            ))
            .unwrap()
            .bpm,
            100
        );
        assert_eq!(
            parse_abc(&plan_abc("Test", "速度100bpm", "words", CotMode::Full, 1))
                .unwrap()
                .bpm,
            100
        );
        assert_eq!(
            parse_abc(&plan_abc("Test", "Café bpm", "words", CotMode::Full, 1))
                .unwrap()
                .bpm,
            92
        );
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "slow to 70–80 BPM").unwrap())
                .unwrap()
                .bpm,
            80
        );
        // Hyphenated ranges and labels must parse as absolute tempo, not negative delta.
        assert_eq!(
            parse_abc(&plan_abc(
                "Test",
                "pop, 90-100 BPM",
                "words",
                CotMode::Full,
                1
            ))
            .unwrap()
            .bpm,
            100
        );
        assert_eq!(
            parse_abc(&plan_abc("Test", "Lo-fi-80BPM", "words", CotMode::Full, 1))
                .unwrap()
                .bpm,
            80
        );
        assert_eq!(
            parse_abc(&apply_edit_instruction(abc, "make it 100-120 BPM").unwrap())
                .unwrap()
                .bpm,
            120
        );
    }

    #[test]
    fn preserves_modal_key_when_transposing() {
        for (start_key, instr, expected_key) in [
            ("Ddor", "transpose +2", "Edor"),
            ("F#phr", "transpose +2", "G#phr"),
            ("Eblyd", "transpose -2", "Dblyd"),
            ("C#loc", "transpose +2", "D#loc"),
            ("Clyd", "transpose +1", "Dblyd"),
        ] {
            let abc = format!("X:1\nM:4/4\nL:1/8\nQ:1/4=100\nK:{start_key}\nD2 E2 F2 G2 |");
            let transposed = apply_edit_instruction(&abc, instr).unwrap();
            let score = parse_abc(&transposed).unwrap();
            assert_eq!(score.key, expected_key, "{start_key} {instr}");
        }
    }

    #[test]
    fn switches_between_parallel_minor_and_major() {
        let abc = "K:C\n\"C\" C E G";
        let minor = apply_edit_instruction(abc, "minor and double-time").unwrap();
        let score = parse_abc(&minor).unwrap();
        assert_eq!(score.key, "Cm");
        assert_eq!(score.bpm, 240);
        assert_eq!(score.notes[1].pitches, [63]);
        assert_eq!(score.chords(), ["Cm"]);
        let major = parse_abc(&apply_edit_instruction(&minor, "major").unwrap()).unwrap();
        assert_eq!(major.notes[1].pitches, [64]);
        assert_eq!(major.chords(), ["C"]);
    }
}

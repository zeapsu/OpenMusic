use std::{collections::HashMap, ops::Range};

use crate::ValidateAbcResponse;

pub const MAX_SCORE_BYTES: usize = 65_536;
pub const MAX_DURATION_SECS: f64 = 300.0;
pub const MIN_BPM: u32 = 20;
pub const MAX_BPM: u32 = 400;
const MAX_REPEAT_EXPANSIONS: usize = 64;
const MAX_NOTES: usize = 32_768;

#[derive(Debug, Clone)]
pub struct Note {
    pub pitches: Vec<u8>,
    pub start_secs: f64,
    pub duration_secs: f64,
    pub(crate) pitch_spans: Vec<Range<usize>>,
}

#[derive(Debug, Clone)]
pub struct ChordChange {
    pub symbol: String,
    pub start_secs: f64,
    pub(crate) span: Option<Range<usize>>,
}

#[derive(Debug)]
pub struct Score {
    pub meter: String,
    pub unit_length: f64,
    pub bpm: u32,
    pub key: String,
    pub notes: Vec<Note>,
    pub chord_changes: Vec<ChordChange>,
    pub duration_secs: f64,
    pub(crate) tonic: u8,
    pub(crate) minor: bool,
    pub(crate) mode_suffix: String,
}

impl Score {
    pub fn chords(&self) -> Vec<String> {
        self.chord_changes
            .iter()
            .map(|chord| chord.symbol.clone())
            .collect()
    }
}

#[derive(Default)]
struct VoiceState {
    notes: Vec<Note>,
    chords: Vec<ChordChange>,
    cursor_secs: f64,
    measure_accidentals: HashMap<(usize, i16), i16>,
    carried_tie_accidentals: HashMap<(usize, i16), i16>,
    last_pitch_accidentals: Vec<((usize, i16), i16)>,
    tie_pending: bool,
    repeat_start_note_idx: usize,
    repeat_start_chord_idx: usize,
    repeat_start_secs: f64,
    first_ending_note_idx: Option<usize>,
    first_ending_chord_idx: Option<usize>,
    first_ending_secs: Option<f64>,
    repeat_expansions: usize,
}

impl VoiceState {
    fn clear_measure_accidentals(&mut self) {
        self.measure_accidentals.clear();
        self.carried_tie_accidentals.clear();
        if self.tie_pending {
            for &(key, alt) in &self.last_pitch_accidentals {
                self.carried_tie_accidentals.insert(key, alt);
            }
        }
    }
    fn mark_repeat_start(&mut self) {
        self.repeat_start_note_idx = self.notes.len();
        self.repeat_start_chord_idx = self.chords.len();
        self.repeat_start_secs = self.cursor_secs;
        self.first_ending_note_idx = None;
        self.first_ending_chord_idx = None;
        self.first_ending_secs = None;
    }

    fn mark_ending(&mut self, ending_num: u8) {
        if ending_num == 1 && self.first_ending_note_idx.is_none() {
            self.first_ending_note_idx = Some(self.notes.len());
            self.first_ending_chord_idx = Some(self.chords.len());
            self.first_ending_secs = Some(self.cursor_secs);
        }
    }

    fn expand_repeat(&mut self) -> Result<(), String> {
        self.repeat_expansions += 1;
        if self.repeat_expansions > MAX_REPEAT_EXPANSIONS {
            return Err("ABC score exceeds maximum repeat count".into());
        }
        let end_note_idx = self.first_ending_note_idx.unwrap_or(self.notes.len());
        let end_chord_idx = self.first_ending_chord_idx.unwrap_or(self.chords.len());
        let end_secs = self.first_ending_secs.unwrap_or(self.cursor_secs);
        let segment_duration = (end_secs - self.repeat_start_secs).max(0.0);
        if segment_duration <= 0.0 || end_note_idx <= self.repeat_start_note_idx {
            self.mark_repeat_start();
            return Ok(());
        }
        if self.cursor_secs + segment_duration > MAX_DURATION_SECS + 1e-8 {
            return Err(format!("ABC score exceeds {MAX_DURATION_SECS} seconds"));
        }
        let added_notes = end_note_idx - self.repeat_start_note_idx;
        if self.notes.len() + added_notes > MAX_NOTES {
            return Err("ABC score exceeds maximum note count after repeat expansion".into());
        }
        let time_shift = self.cursor_secs - self.repeat_start_secs;
        let cloned_notes: Vec<Note> = self.notes[self.repeat_start_note_idx..end_note_idx]
            .iter()
            .map(|note| Note {
                pitches: note.pitches.clone(),
                start_secs: note.start_secs + time_shift,
                duration_secs: note.duration_secs,
                // Cloned repeat notes must not reference original source spans so planner edits
                // modify each source token exactly once.
                pitch_spans: vec![],
            })
            .collect();
        let cloned_chords: Vec<ChordChange> = self.chords
            [self.repeat_start_chord_idx..end_chord_idx]
            .iter()
            .map(|chord| ChordChange {
                symbol: chord.symbol.clone(),
                start_secs: chord.start_secs + time_shift,
                span: None,
            })
            .collect();
        self.notes.extend(cloned_notes);
        self.chords.extend(cloned_chords);
        self.cursor_secs += segment_duration;
        self.mark_repeat_start();
        Ok(())
    }
}

pub fn validate_abc(abc: &str) -> ValidateAbcResponse {
    match parse_abc(abc) {
        Ok(score) => ValidateAbcResponse {
            valid: true,
            bpm: Some(score.bpm),
            key: Some(score.key.clone()),
            meter: Some(score.meter.clone()),
            note_count: score.notes.iter().map(|note| note.pitches.len()).sum(),
            chords: score.chords(),
            estimated_duration_secs: Some(score.duration_secs),
            errors: vec![],
        },
        Err(error) => ValidateAbcResponse {
            valid: false,
            bpm: None,
            key: None,
            meter: None,
            note_count: 0,
            chords: vec![],
            estimated_duration_secs: None,
            errors: vec![error],
        },
    }
}

pub fn parse_abc(abc: &str) -> Result<Score, String> {
    if abc.len() > MAX_SCORE_BYTES {
        return Err(format!("ABC score exceeds {MAX_SCORE_BYTES} bytes"));
    }
    let mut score = Score {
        meter: "4/4".into(),
        unit_length: 0.125,
        bpm: 120,
        key: "C".into(),
        notes: vec![],
        chord_changes: vec![],
        duration_secs: 0.0,
        tonic: 0,
        minor: false,
        mode_suffix: String::new(),
    };
    let mut signature = [0; 7];
    let mut next_measure = 1.0;
    let mut explicit_unit = false;
    let mut voices: HashMap<String, VoiceState> = HashMap::new();
    let mut voice_order: Vec<String> = vec![];
    let mut current_voice = "default".to_string();
    let mut has_notes = false;
    let mut offset = 0;

    for (index, raw_line) in abc.split_inclusive('\n').enumerate() {
        let line_offset = offset + raw_line.len() - raw_line.trim_start().len();
        offset += raw_line.len();
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('%') {
            continue;
        }
        let first = line.as_bytes().first().copied();
        let is_note_or_rest = first
            .is_some_and(|b| matches!(b, b'A'..=b'G' | b'a'..=b'g' | b'z' | b'x' | b'Z' | b'X'));
        let is_field = line.as_bytes().get(1) == Some(&b':')
            && first.is_some_and(|b| b.is_ascii_alphabetic())
            && !(is_note_or_rest && matches!(line.as_bytes().get(2), Some(b'|' | b':')));
        let result = if is_field {
            let (field, value) = line.split_at(2);
            let value = value.split('%').next().unwrap_or_default().trim();
            match field {
                "M:" | "L:" | "Q:" | "K:" if has_notes => Err(
                    "Meter, unit length, tempo and key changes inside the score are unsupported"
                        .into(),
                ),
                "M:" => {
                    let meter = match value {
                        "C" => "4/4",
                        "C|" => "2/2",
                        _ => value,
                    };
                    fraction(meter).map(|length| {
                        score.meter = value.to_string();
                        next_measure = length;
                        if !explicit_unit {
                            score.unit_length = if length < 0.75 { 0.0625 } else { 0.125 };
                        }
                    })
                }
                "L:" => fraction(value).map(|length| {
                    score.unit_length = length;
                    explicit_unit = true;
                }),
                "Q:" => tempo(value).map(|bpm| score.bpm = bpm),
                "K:" => key_signature(value).map(|(accidentals, tonic, minor, mode_suffix)| {
                    signature = accidentals;
                    score.tonic = tonic;
                    score.minor = minor;
                    score.mode_suffix = mode_suffix;
                    score.key = value.to_string();
                }),
                "V:" => {
                    let voice_id = voice_id_from_field(value)?;
                    if !voices.contains_key(&voice_id) {
                        voice_order.push(voice_id.clone());
                        voices.insert(voice_id.clone(), VoiceState::default());
                    }
                    current_voice = voice_id;
                    Ok(())
                }
                "w:" | "W:" | "X:" | "T:" | "C:" | "O:" | "R:" | "S:" | "N:" | "Z:" | "A:"
                | "B:" | "D:" | "F:" | "G:" | "H:" | "P:" | "I:" => Ok(()),
                _ => Err(format!("Unsupported ABC field {field}")),
            }
        } else {
            let seconds_per_unit = score.unit_length * 240.0 / f64::from(score.bpm);
            let measure_units = next_measure / score.unit_length;
            if !voices.contains_key(&current_voice) {
                voice_order.push(current_voice.clone());
                voices.insert(current_voice.clone(), VoiceState::default());
            }
            let mut lexer = MusicLine {
                line,
                offset: line_offset,
                cursor: 0,
                signature,
                voices: &mut voices,
                voice_order: &mut voice_order,
                current_voice: &mut current_voice,
            };
            let res = lexer.read(seconds_per_unit, measure_units);
            if voices.values().any(|v| !v.notes.is_empty()) {
                has_notes = true;
            }
            res
        };
        result.map_err(|error| format!("Line {}: {error}", index + 1))?;
    }

    let mut total_notes = 0usize;
    for voice_id in &voice_order {
        if let Some(voice) = voices.remove(voice_id) {
            total_notes += voice.notes.len();
            if total_notes > MAX_NOTES {
                return Err("ABC score exceeds maximum note count".into());
            }
            score.duration_secs = score.duration_secs.max(voice.cursor_secs);
            score.notes.extend(voice.notes);
            score.chord_changes.extend(voice.chords);
        }
    }
    if score.notes.is_empty() {
        return Err("ABC score contains no notes or rests".into());
    }
    score.notes.sort_by(|a, b| {
        a.start_secs
            .partial_cmp(&b.start_secs)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    score.chord_changes.sort_by(|a, b| {
        a.start_secs
            .partial_cmp(&b.start_secs)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(score)
}

fn voice_id_from_field(value: &str) -> Result<String, String> {
    let id = value.split_whitespace().next().unwrap_or_default().trim();
    if id.is_empty() {
        return Err("Voice declaration V: requires a voice identifier".into());
    }
    Ok(id.to_string())
}

fn fraction(value: &str) -> Result<f64, String> {
    let (numerator, denominator) = value
        .split_once('/')
        .ok_or_else(|| format!("Expected a fraction, found {value:?}"))?;
    let parse = |part: &str| {
        part.trim()
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=128).contains(n))
            .ok_or_else(|| format!("Invalid fraction {value:?}; both parts must be in 1..=128"))
    };
    Ok(f64::from(parse(numerator)?) / f64::from(parse(denominator)?))
}

fn tempo(value: &str) -> Result<u32, String> {
    let value = if let Some(annotation) = value.strip_prefix('"') {
        annotation
            .split_once('"')
            .map_or("", |(_, remainder)| remainder.trim())
    } else {
        value
    };
    let (beat, rate) = value
        .split_once('=')
        .map_or(Ok((0.25, value)), |(beat, rate)| {
            fraction(beat.trim()).map(|beat| (beat, rate.trim()))
        })?;
    let rate = rate
        .split_whitespace()
        .next()
        .and_then(|rate| rate.parse::<u32>().ok())
        .ok_or_else(|| {
            format!("Invalid tempo {value:?}; expected BPM or a beat fraction followed by =BPM")
        })?;
    let bpm = (f64::from(rate) * beat * 4.0).round();
    if !(f64::from(MIN_BPM)..=f64::from(MAX_BPM)).contains(&bpm) {
        return Err(format!(
            "Quarter-note BPM must be within {MIN_BPM}..={MAX_BPM}"
        ));
    }
    Ok(bpm as u32)
}

const NATURAL: [i16; 7] = [0, 2, 4, 5, 7, 9, 11];

fn letter_index(letter: u8) -> Option<usize> {
    b"CDEFGAB"
        .iter()
        .position(|&value| value == letter.to_ascii_uppercase())
}

pub(crate) fn chord_root(chord: &str) -> Option<(u8, &str)> {
    let (root, rest, _) = root(chord)?;
    Some((root, rest))
}

fn root(name: &str) -> Option<(u8, &str, i8)> {
    let letter = *name.as_bytes().first()?;
    let index = letter_index(letter)?;
    let (alteration, offset) = match name.as_bytes().get(1) {
        Some(b'#') => (1, 2),
        Some(b'b') => (-1, 2),
        _ => (0, 1),
    };
    let fifths = [0, 2, 4, -1, 1, 3, 5][index] + alteration * 7;
    Some((
        (NATURAL[index] + i16::from(alteration)).rem_euclid(12) as u8,
        &name[offset..],
        fifths,
    ))
}

pub(crate) fn is_valid_key_signature(value: &str) -> bool {
    key_signature(value).is_ok()
}

fn key_signature(value: &str) -> Result<([i16; 7], u8, bool, String), String> {
    if value.eq_ignore_ascii_case("none") {
        return Ok(([0; 7], 0, false, String::new()));
    }
    let (tonic, raw_mode, fifths) = root(value).ok_or_else(|| format!("Invalid key {value:?}"))?;
    let trimmed_mode = raw_mode.trim();
    let mode = trimmed_mode.to_ascii_lowercase();
    let (offset, canonical_suffix) = match mode.as_str() {
        "" | "maj" | "major" | "ion" | "ionian" => (0, ""),
        "dor" | "dorian" => (-2, "dor"),
        "phr" | "phrygian" => (-4, "phr"),
        "lyd" | "lydian" => (1, "lyd"),
        "mix" | "mixolydian" => (-1, "mix"),
        "m" | "min" | "minor" | "aeo" | "aeolian" => (-3, "m"),
        "loc" | "locrian" => (-5, "loc"),
        _ => return Err(format!("Unsupported key {value:?}")),
    };
    let count = fifths + offset;
    if !(-7..=7).contains(&count) {
        return Err(format!("Key signature {value:?} has too many accidentals"));
    }
    let mut signature = [0; 7];
    let order = if count < 0 {
        [6, 2, 5, 1, 4, 0, 3]
    } else {
        [3, 0, 4, 1, 5, 2, 6]
    };
    for index in order.into_iter().take(usize::from(count.unsigned_abs())) {
        signature[index] = i16::from(count.signum());
    }
    Ok((signature, tonic, offset == -3, canonical_suffix.to_string()))
}

struct ParsedPitch {
    pitch: u8,
    span: Range<usize>,
    accidental: ((usize, i16), i16),
}

struct MusicLine<'a> {
    line: &'a str,
    offset: usize,
    cursor: usize,
    signature: [i16; 7],
    voices: &'a mut HashMap<String, VoiceState>,
    voice_order: &'a mut Vec<String>,
    current_voice: &'a mut String,
}

impl MusicLine<'_> {
    fn peek(&self) -> Option<u8> {
        self.line.as_bytes().get(self.cursor).copied()
    }

    fn peek_at(&self, delta: usize) -> Option<u8> {
        self.line.as_bytes().get(self.cursor + delta).copied()
    }

    fn voice_mut(&mut self) -> &mut VoiceState {
        if !self.voices.contains_key(self.current_voice) {
            self.voice_order.push(self.current_voice.clone());
            self.voices
                .insert(self.current_voice.clone(), VoiceState::default());
        }
        self.voices.entry(self.current_voice.clone()).or_default()
    }

    fn read(&mut self, seconds_per_unit: f64, measure_units: f64) -> Result<(), String> {
        while let Some(token) = self.peek() {
            match token {
                b'%' => break,
                b'|' => self.read_barline()?,
                b':' => self.read_repeat_barline()?,
                b'[' if self.peek_at(1) == Some(b'V') && self.peek_at(2) == Some(b':') => {
                    self.cursor += 3;
                    let start = self.cursor;
                    let end = self.line[start..]
                        .find(']')
                        .ok_or("Unclosed inline voice field [V:...]")?;
                    let value = self.line[start..start + end].trim();
                    let voice_id = voice_id_from_field(value)?;
                    if !self.voices.contains_key(&voice_id) {
                        self.voice_order.push(voice_id.clone());
                        self.voices.insert(voice_id.clone(), VoiceState::default());
                    }
                    *self.current_voice = voice_id;
                    self.cursor = start + end + 1;
                }
                b'[' if self.peek_at(1) == Some(b'|') => {
                    self.voice_mut().clear_measure_accidentals();
                    self.cursor += 2;
                    if self.peek() == Some(b':') {
                        self.cursor += 1;
                        self.voice_mut().mark_repeat_start();
                    }
                }
                b'[' if self
                    .peek_at(1)
                    .is_some_and(|byte| byte.is_ascii_digit() && byte != b'0') =>
                {
                    let ending_num = self.peek_at(1).unwrap_or(b'1') - b'0';
                    self.voice_mut().clear_measure_accidentals();
                    self.voice_mut().mark_ending(ending_num);
                    self.cursor += 2;
                    while self
                        .peek()
                        .is_some_and(|b| b.is_ascii_digit() || b == b',' || b == b'-')
                    {
                        self.cursor += 1;
                    }
                }
                b'-' => {
                    self.voice_mut().tie_pending = true;
                    self.cursor += 1;
                }
                b']' | b' ' | b'\t' | b'(' | b')' | b'\\' => self.cursor += 1,
                b'"' => self.annotation()?,
                b'!' | b'+' => {
                    self.cursor += 1;
                    let delimiter = char::from(token);
                    let end = self.line[self.cursor..]
                        .find(delimiter)
                        .ok_or("Unclosed decoration")?;
                    self.cursor += end + 1;
                }
                b'A'..=b'G'
                | b'a'..=b'g'
                | b'^'
                | b'_'
                | b'='
                | b'['
                | b'z'
                | b'x'
                | b'Z'
                | b'X' => {
                    let mut pitches = vec![];
                    let mut pitch_spans = vec![];
                    let mut group_accidentals = vec![];
                    let mut multiplier = 1.0;
                    match token {
                        b'z' | b'x' | b'Z' | b'X' => {
                            self.cursor += 1;
                            if matches!(token, b'Z' | b'X') {
                                multiplier = measure_units;
                            }
                        }
                        b'[' => {
                            self.cursor += 1;
                            while self.peek() != Some(b']') {
                                let parsed = self.pitch()?;
                                pitches.push(parsed.pitch);
                                pitch_spans.push(parsed.span);
                                group_accidentals.push(parsed.accidental);
                            }
                            self.cursor += 1;
                            if pitches.is_empty() {
                                return Err("Empty bracketed note group".into());
                            }
                        }
                        _ => {
                            let parsed = self.pitch()?;
                            pitches.push(parsed.pitch);
                            pitch_spans.push(parsed.span);
                            group_accidentals.push(parsed.accidental);
                        }
                    }
                    let duration_secs = self.length()? * multiplier * seconds_per_unit;
                    let voice = self.voice_mut();
                    voice.tie_pending = false;
                    voice.carried_tie_accidentals.clear();
                    voice.last_pitch_accidentals = group_accidentals;
                    if voice.cursor_secs + duration_secs > MAX_DURATION_SECS + 1e-8 {
                        return Err(format!("ABC score exceeds {MAX_DURATION_SECS} seconds"));
                    }
                    if voice.notes.len() + 1 > MAX_NOTES {
                        return Err("ABC score exceeds maximum note count".into());
                    }
                    voice.notes.push(Note {
                        pitches,
                        pitch_spans,
                        start_secs: voice.cursor_secs,
                        duration_secs,
                    });
                    voice.cursor_secs += duration_secs;
                }
                _ => {
                    let character = self.line[self.cursor..].chars().next().unwrap_or_default();
                    return Err(format!(
                        "Unexpected ABC character {character:?} at column {}",
                        self.cursor + 1
                    ));
                }
            }
        }
        Ok(())
    }

    fn read_barline(&mut self) -> Result<(), String> {
        self.voice_mut().clear_measure_accidentals();
        self.cursor += 1;
        while self.peek() == Some(b'|') || self.peek() == Some(b']') {
            self.cursor += 1;
        }
        if self.peek() == Some(b':') {
            while self.peek() == Some(b':') {
                self.cursor += 1;
            }
            self.voice_mut().mark_repeat_start();
        } else if self
            .peek()
            .is_some_and(|byte| byte.is_ascii_digit() && byte != b'0')
        {
            let ending_num = self.peek().unwrap_or(b'1') - b'0';
            self.voice_mut().mark_ending(ending_num);
            self.cursor += 1;
            while self
                .peek()
                .is_some_and(|b| b.is_ascii_digit() || b == b',' || b == b'-')
            {
                self.cursor += 1;
            }
        }
        Ok(())
    }

    fn read_repeat_barline(&mut self) -> Result<(), String> {
        self.voice_mut().clear_measure_accidentals();
        let mut colons = 0usize;
        while self.peek() == Some(b':') {
            self.cursor += 1;
            colons += 1;
        }
        if colons >= 2 {
            // `::` closes the current repeat and opens the next one.
            self.voice_mut().expand_repeat()?;
            return Ok(());
        }
        if self.peek() == Some(b'|') {
            while self.peek() == Some(b'|') || self.peek() == Some(b']') {
                self.cursor += 1;
            }
            let also_opens = self.peek() == Some(b':');
            while self.peek() == Some(b':') {
                self.cursor += 1;
            }
            self.voice_mut().expand_repeat()?;
            if also_opens {
                self.voice_mut().mark_repeat_start();
            } else if self
                .peek()
                .is_some_and(|byte| byte.is_ascii_digit() && byte != b'0')
            {
                let ending_num = self.peek().unwrap_or(b'2') - b'0';
                self.voice_mut().mark_ending(ending_num);
                self.cursor += 1;
                while self
                    .peek()
                    .is_some_and(|b| b.is_ascii_digit() || b == b',' || b == b'-')
                {
                    self.cursor += 1;
                }
            }
            return Ok(());
        }
        // Stray single ':' treated as repeat close if notes precede it.
        self.voice_mut().expand_repeat()?;
        Ok(())
    }

    fn annotation(&mut self) -> Result<(), String> {
        self.cursor += 1;
        let start = self.cursor;
        self.cursor += self.line[start..]
            .find('"')
            .ok_or("Unclosed chord annotation")?;
        let symbol = self.line[start..self.cursor].to_string();
        let span = (self.offset + start)..(self.offset + self.cursor);
        if matches!(symbol.as_bytes().first(), Some(b'A'..=b'G'))
            && !symbol.chars().any(char::is_whitespace)
        {
            let voice = self.voice_mut();
            let start_secs = voice.cursor_secs;
            voice.chords.push(ChordChange {
                symbol,
                start_secs,
                span: Some(span),
            });
        }
        self.cursor += 1;
        Ok(())
    }

    fn pitch(&mut self) -> Result<ParsedPitch, String> {
        let start = self.cursor;
        let accidental = match self.peek() {
            Some(mark @ (b'^' | b'_')) => {
                self.cursor += 1;
                let count = if self.peek() == Some(mark) {
                    self.cursor += 1;
                    2
                } else {
                    1
                };
                Some(if mark == b'^' { count } else { -count })
            }
            Some(b'=') => {
                self.cursor += 1;
                Some(0)
            }
            _ => None,
        };
        let letter = self.peek().ok_or("Incomplete note")?;
        let index =
            letter_index(letter).ok_or("Expected note A–G after accidental or inside brackets")?;
        self.cursor += 1;
        let mut octave = if letter.is_ascii_lowercase() { 5 } else { 4 };
        while let Some(mark @ (b',' | b'\'')) = self.peek() {
            octave += if mark == b',' { -1 } else { 1 };
            if !(-2..=10).contains(&octave) {
                return Err("Note octave is outside MIDI range".into());
            }
            self.cursor += 1;
        }
        let signature = self.signature[index];
        let alteration = {
            let voice = self.voice_mut();
            if let Some(alt) = accidental {
                voice.measure_accidentals.insert((index, octave), alt);
                alt
            } else if let Some(&alt) = voice.measure_accidentals.get(&(index, octave)) {
                alt
            } else if let Some(alt) = voice.carried_tie_accidentals.remove(&(index, octave)) {
                alt
            } else {
                signature
            }
        };
        let pitch = u8::try_from(12 * (octave + 1) + NATURAL[index] + alteration)
            .ok()
            .filter(|&value| value < 128)
            .ok_or("Note pitch is outside MIDI range")?;
        Ok(ParsedPitch {
            pitch,
            span: (self.offset + start)..(self.offset + self.cursor),
            accidental: ((index, octave), alteration),
        })
    }

    fn number(&mut self) -> Result<Option<u32>, String> {
        let start = self.cursor;
        while self.peek().is_some_and(|byte| byte.is_ascii_digit()) {
            self.cursor += 1;
        }
        if start == self.cursor {
            return Ok(None);
        }
        let value = self.line[start..self.cursor]
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=1024).contains(n));
        value
            .map(Some)
            .ok_or_else(|| "Note length must be within 1..=1024".into())
    }

    fn length(&mut self) -> Result<f64, String> {
        let numerator = self.number()?.unwrap_or(1);
        let mut slashes = 0;
        while self.peek() == Some(b'/') {
            self.cursor += 1;
            slashes += 1;
            if slashes > 10 {
                return Err("Note length has too many slashes".into());
            }
        }
        let denominator = if slashes == 0 {
            1
        } else if let Some(denominator) = self.number()? {
            if slashes != 1 {
                return Err("Use a single slash before an explicit note length denominator".into());
            }
            denominator
        } else {
            1 << slashes
        };
        Ok(f64::from(numerator) / f64::from(denominator))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_musical_metadata_and_resolves_notes() {
        let score = parse_abc("X:1\nT:Crepúsculo\nM:3/4\nL:1/8\nQ:1/8=184\nK:G\n  \"Am7\"F =F F/2 z/ | \"D7\"F c, ^C'2 [EG] % comment").unwrap();
        assert_eq!(score.chords(), ["Am7", "D7"]);
        assert_eq!(score.bpm, 92);
        assert_eq!(score.key, "G");
        assert_eq!(score.meter, "3/4");
        assert_eq!(score.notes[0].pitches, [66]);
        assert_eq!(score.notes[2].pitches, [65]);
        assert!(score.notes[3].pitches.is_empty());
        assert_eq!(score.notes[4].pitches, [66]);
        assert_eq!(score.notes[5].pitches, [60]);
        assert_eq!(score.notes[6].pitches, [73]);
        assert_eq!(score.notes[7].pitches, [64, 67]);
        assert!((score.duration_secs - 240.0 / 92.0).abs() < 1e-8);
    }

    #[test]
    fn rejects_malformed_or_extreme_scores() {
        for malformed in [
            "",
            "K:C\n",
            "M:4/0\nK:C\nC",
            "Q:0\nC",
            "L:0/8\nC",
            "K:what\nC",
            "\"Am",
            "C/0",
            "C0",
            "C12345678901234567890",
            "C'''''''''''''''",
            "[CEG",
            "[]",
            "C界",
            "C/4294967299",
            "Q:20\nC1024",
            "V:\nK:C\nC",
        ] {
            let response = validate_abc(malformed);
            assert!(!response.valid, "{malformed:?}");
            assert!(!response.errors.is_empty());
        }
        assert!(!validate_abc(&" ".repeat(MAX_SCORE_BYTES + 1)).valid);
    }

    #[test]
    fn supports_default_unit_length_and_whole_measure_rests() {
        let score = parse_abc("M:2/4\nQ:120\nK:C\nC Z2").unwrap();
        assert_eq!(score.unit_length, 0.0625);
        assert_eq!(score.duration_secs, 2.125);
    }

    #[test]
    fn supports_yue2_multivoice_scores_and_ties() {
        let yue2_cover = "\
X:1
T:
M:4/4
L:1/32
Q:1/4=93
V: Vocal clef=treble name=\"Vocal Melody\" snm=\"Vocal\"
V: Ins clef=treble name=\"Ins Melody\" snm=\"Inst.\"
K:D
% intro
V: Vocal
z24z8|z32|
V: Ins
Z|z4A2d2z2A2z2e2z2A2f4e4d4|
% chorus
V: Vocal
a8d'4c'4c'4a4f4f4-|f8z16f2g2f2g2|
V: Ins
Z2|";
        let score = parse_abc(yue2_cover).unwrap();
        assert_eq!(score.bpm, 93);
        assert_eq!(score.key, "D");
        // 4 bars of 4/4 at 93 BPM = 4 * 240 / 93 secs (both voices run in parallel).
        assert!((score.duration_secs - (4.0 * 240.0 / 93.0)).abs() < 1e-6);
        assert!(score.notes.iter().any(|n| n.pitches.contains(&81))); // a5
    }

    #[test]
    fn expands_repeat_barlines_and_numbered_endings() {
        let repeated = parse_abc("M:4/4\nL:1/4\nQ:1/4=120\nK:C\n|: \"C\" C D :|").unwrap();
        assert_eq!(repeated.notes.len(), 4);
        assert_eq!(repeated.chords(), ["C", "C"]);
        assert!((repeated.duration_secs - 2.0).abs() < 1e-8);

        let endings = parse_abc("M:4/4\nL:1/4\nQ:1/4=120\nK:C\n|: C D |1 E F :|2 G A |").unwrap();
        // Plays C D E F (1st pass) then C D (repeat up to |1) then G A (2nd ending) = 8 quarter notes = 4s
        assert_eq!(endings.notes.len(), 8);
        assert!((endings.duration_secs - 4.0).abs() < 1e-8);
    }

    #[test]
    fn preserves_modal_key_suffix() {
        let dorian = parse_abc("K:Ddor\nD E F G").unwrap();
        assert_eq!(dorian.mode_suffix, "dor");
        assert!(!dorian.minor);
    }

    #[test]
    fn carries_tied_accidentals_across_barlines_and_parses_repeat_lines() {
        let tied = parse_abc("M:4/4\nL:1/4\nQ:120\nK:C\n^c-|c c").unwrap();
        assert_eq!(tied.notes[0].pitches, [73]);
        assert_eq!(tied.notes[1].pitches, [73]);
        // Untied note later in the next measure reverts to key signature (C natural = 72).
        assert_eq!(tied.notes[2].pitches, [72]);

        // Valid header fields whose values start with '|' or ':' stay header fields.
        let titled = parse_abc("X:1\nT:| Live\nM:4/4\nL:1/4\nQ:120\nK:C\nC D").unwrap();
        assert_eq!(titled.notes.len(), 2);

        // Lines starting with `D:|` or `E:|` must be parsed as music, not header fields.
        let line_repeat = parse_abc("M:4/4\nL:1/4\nQ:120\nK:C\n|:C\nD:|2 E|").unwrap();
        assert_eq!(line_repeat.notes.len(), 5); // C, D, C, D, E
        let e_repeat = parse_abc("M:4/4\nL:1/4\nQ:120\nK:C\n|:C\nE:|").unwrap();
        assert_eq!(e_repeat.notes.len(), 4);
    }
}

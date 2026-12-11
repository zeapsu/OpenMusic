use std::{io::Cursor, net::SocketAddr, time::Duration};

use async_trait::async_trait;
use base64::{Engine, engine::general_purpose::STANDARD};
use openmusic_core::{
    CotMode, GenerationMode, Track,
    abc::parse_abc,
    planner::{apply_edit_instruction, plan_abc},
    synth::{self, SAMPLE_RATE, WAVEFORM_BINS},
};
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};

use crate::{AppError, storage::AudioFormat};

const MAX_WORKER_CHORDS: usize = 512;
const MAX_CHORD_LEN: usize = 32;

pub(crate) struct GenerationJob {
    pub track: Track,
    pub duration_hint: f64,
    pub edit_instruction: Option<String>,
    pub render_abc: Option<String>,
}

pub(crate) struct GeneratedAudio {
    pub bytes: Vec<u8>,
    pub format: AudioFormat,
    pub abc_score: Option<String>,
    pub chords: Vec<String>,
    pub bpm: Option<u32>,
    pub duration_secs: f64,
    pub sample_rate: u32,
    pub waveform: Vec<f32>,
}

#[async_trait]
pub(crate) trait InferenceEngine: Send + Sync {
    fn name(&self) -> &'static str;
    async fn generate(&self, job: &GenerationJob) -> Result<GeneratedAudio, String>;
}

pub(crate) struct SynthPreviewEngine;

#[async_trait]
impl InferenceEngine for SynthPreviewEngine {
    fn name(&self) -> &'static str {
        "synth-preview"
    }

    async fn generate(&self, job: &GenerationJob) -> Result<GeneratedAudio, String> {
        let abc = job
            .render_abc
            .clone()
            .or_else(|| {
                job.track
                    .abc_score
                    .clone()
                    .filter(|score| !score.trim().is_empty())
            })
            .ok_or("Missing preview ABC score")?;
        let cot = job.track.cot;
        tokio::task::spawn_blocking(move || {
            let score = parse_abc(&abc)?;
            let audio = synth::render_wav(&score);
            let (published_abc, published_chords) = if cot == CotMode::Off {
                (Some(String::new()), vec![])
            } else {
                (Some(abc), score.chords())
            };
            Ok(GeneratedAudio {
                bytes: audio.wav,
                format: AudioFormat::Wav,
                abc_score: published_abc,
                chords: published_chords,
                bpm: Some(score.bpm),
                duration_secs: audio.duration_secs,
                sample_rate: SAMPLE_RATE,
                waveform: audio.waveform,
            })
        })
        .await
        .map_err(|error| format!("Preview renderer stopped: {error}"))?
    }
}

#[derive(Clone)]
pub(crate) struct Yue2HttpEngine {
    client: Client,
    health: Url,
    generate: Url,
}

impl Yue2HttpEngine {
    pub(crate) fn new(url: &Url, timeout: Duration) -> Result<Self, AppError> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(
                "localhost",
                &[
                    SocketAddr::from(([127, 0, 0, 1], 0)),
                    SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], 0)),
                ],
            )
            .connect_timeout(Duration::from_secs(3))
            .timeout(timeout)
            .build()
            .map_err(AppError::internal)?;
        let mut base = url.clone();
        if !base.path().ends_with('/') {
            base.path_segments_mut()
                .map_err(|()| AppError::bad_request("Invalid YuE2 base URL"))?
                .push("");
        }
        Ok(Self {
            client,
            health: base.join("health").map_err(AppError::internal)?,
            generate: base.join("generate").map_err(AppError::internal)?,
        })
    }

    pub(crate) async fn reachable(&self) -> bool {
        #[derive(Deserialize)]
        struct WorkerHealth {
            status: String,
        }

        let result = async {
            let response = self
                .client
                .get(self.health.clone())
                .timeout(Duration::from_secs(2))
                .send()
                .await
                .map_err(|_| "Worker health request failed".to_owned())?;
            let body = response_body(response, 4096).await?;
            serde_json::from_slice::<WorkerHealth>(&body)
                .map_err(|_| "Invalid worker health response".to_owned())
        }
        .await;
        result.is_ok_and(|health| health.status == "ok")
    }
}

#[derive(Serialize)]
struct WorkerRequest<'a> {
    job_id: &'a str,
    style: &'a str,
    lyrics: &'a str,
    cot: CotMode,
    cfg_scale: f32,
    seed: u64,
    abc_score: Option<&'a str>,
    mode: GenerationMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    edit_instruction: Option<&'a str>,
}

#[derive(Deserialize)]
struct WorkerResponse {
    job_id: String,
    abc_score: Option<String>,
    chords: Vec<String>,
    bpm: Option<u32>,
    duration_secs: f64,
    sample_rate: u32,
    audio_format: String,
    audio_base64: String,
}

#[async_trait]
impl InferenceEngine for Yue2HttpEngine {
    fn name(&self) -> &'static str {
        "yue2"
    }

    async fn generate(&self, job: &GenerationJob) -> Result<GeneratedAudio, String> {
        // Sized to transfer full-length 48 kHz stereo FLAC or 16-bit WAV renders safely.
        const MAX_RESPONSE_BYTES: usize = 160 * 1024 * 1024;
        let track = &job.track;
        let abc_for_worker = if track.cot == CotMode::Off {
            None
        } else {
            track
                .abc_score
                .as_deref()
                .filter(|abc| !abc.trim().is_empty())
        };
        let mut request = WorkerRequest {
            job_id: &track.id,
            style: &track.style,
            lyrics: &track.lyrics,
            cot: track.cot,
            cfg_scale: track.cfg_scale,
            seed: track.seed,
            abc_score: abc_for_worker,
            mode: track.mode,
            edit_instruction: job.edit_instruction.as_deref(),
        };
        let mut response = self.request_generation(&request).await?;
        if response.status() == reqwest::StatusCode::UNPROCESSABLE_ENTITY
            && let Some(instruction) = request.edit_instruction
        {
            // The v1 worker can reject the optional instruction before starting inference.
            let body = read_body(response, 8192).await?;
            if !rejects_edit_instruction(&body) {
                return Err("YuE2 worker returned HTTP 422 Unprocessable Entity".into());
            }
            if track.cot == CotMode::Off {
                request.edit_instruction = None;
                response = self.request_generation(&request).await?;
            } else {
                let base = abc_for_worker.map(str::to_owned).unwrap_or_else(|| {
                    plan_abc(
                        &track.title,
                        &track.style,
                        &track.lyrics,
                        track.cot,
                        track.seed,
                    )
                });
                let edited = apply_edit_instruction(&base, instruction)?;
                request.abc_score = Some(&edited);
                request.edit_instruction = None;
                response = self.request_generation(&request).await?;
            }
        }
        let body = response_body(response, MAX_RESPONSE_BYTES).await?;
        let id = track.id.clone();
        let cot = track.cot;
        tokio::task::spawn_blocking(move || decode_worker_audio(&body, &id, cot))
            .await
            .map_err(|error| format!("Worker audio decoder stopped: {error}"))?
    }
}

impl Yue2HttpEngine {
    async fn request_generation(
        &self,
        request: &WorkerRequest<'_>,
    ) -> Result<reqwest::Response, String> {
        self.client
            .post(self.generate.clone())
            .json(request)
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    "YuE2 worker request timed out".to_string()
                } else {
                    "Could not connect to the YuE2 worker".to_string()
                }
            })
    }
}

fn rejects_edit_instruction(body: &[u8]) -> bool {
    let Ok(rejection) = serde_json::from_slice::<serde_json::Value>(body) else {
        return false;
    };
    rejection["detail"].as_array().is_some_and(|errors| {
        errors.len() == 1
            && errors.iter().all(|error| {
                error["type"] == "extra_forbidden"
                    && error["loc"] == serde_json::json!(["body", "edit_instruction"])
            })
    })
}

async fn response_body(response: reqwest::Response, cap: usize) -> Result<Vec<u8>, String> {
    if !response.status().is_success() {
        return Err(format!("YuE2 worker returned HTTP {}", response.status()));
    }
    read_body(response, cap).await
}

async fn read_body(mut response: reqwest::Response, cap: usize) -> Result<Vec<u8>, String> {
    if response
        .content_length()
        .is_some_and(|size| size > cap as u64)
    {
        return Err("YuE2 worker response exceeded the size limit".into());
    }
    let mut body = vec![];
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "YuE2 worker response was interrupted")?
    {
        if chunk.len() > cap - body.len() {
            return Err("YuE2 worker response exceeded the size limit".into());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

fn decode_worker_audio(body: &[u8], id: &str, cot: CotMode) -> Result<GeneratedAudio, String> {
    let response: WorkerResponse =
        serde_json::from_slice(body).map_err(|_| "Invalid YuE2 worker response")?;
    if response.job_id != id
        || !response.duration_secs.is_finite()
        || response.duration_secs <= 0.0
        || response.sample_rate != SAMPLE_RATE
    {
        return Err("Invalid job ID, sample rate or duration returned by the YuE2 worker".into());
    }
    if response.chords.len() > MAX_WORKER_CHORDS
        || response
            .chords
            .iter()
            .any(|chord| chord.chars().count() > MAX_CHORD_LEN)
    {
        return Err("YuE2 worker returned too many or oversized chord symbols".into());
    }
    let (abc_score, chords) = if cot == CotMode::Off {
        (Some(String::new()), vec![])
    } else {
        let abc = response.abc_score.filter(|abc| !abc.trim().is_empty());
        if let Some(score) = &abc {
            if score.chars().count() > 50_000 || score.contains('\0') {
                return Err("YuE2 worker returned an oversized or malformed ABC score".into());
            }
            // Real YuE2-3B scores occasionally include extended ABC notation (e.g. grace notes
            // or tuplets). Log a warning rather than discarding a completed multi-minute render.
            if let Err(error) = parse_abc(score) {
                eprintln!(
                    "Warning: YuE2 worker ABC score for {id} could not be parsed by preview parser: {error}"
                );
            }
        }
        (abc, response.chords)
    };
    let bytes = STANDARD
        .decode(response.audio_base64)
        .map_err(|_| "Invalid base64 audio from YuE2 worker")?;
    let (format, waveform, duration_secs) = match response.audio_format.as_str() {
        "wav" => (
            AudioFormat::Wav,
            synth::waveform_from_wav(&bytes).ok_or("Invalid PCM WAV audio from YuE2 worker")?,
            response.duration_secs,
        ),
        "flac" => {
            let (peaks, decoded_duration) = decode_stereo_flac(&bytes)?;
            (AudioFormat::Flac, peaks, decoded_duration)
        }
        _ => return Err("Unsupported audio returned by the YuE2 worker".into()),
    };
    Ok(GeneratedAudio {
        bytes,
        format,
        abc_score,
        chords,
        bpm: response.bpm,
        duration_secs,
        sample_rate: response.sample_rate,
        waveform,
    })
}

fn decode_stereo_flac(bytes: &[u8]) -> Result<(Vec<f32>, f64), String> {
    // Hard cap on decoded duration (10 min at 48 kHz) to defeat compressed-silence memory bombs.
    const MAX_DECODED_FRAMES: usize = 600 * SAMPLE_RATE as usize;

    let mut reader = claxon::FlacReader::new(Cursor::new(bytes))
        .map_err(|_| "Invalid FLAC stream from worker")?;
    let info = reader.streaminfo();
    if info.sample_rate != SAMPLE_RATE
        || info.channels != 2
        || !(8..=32).contains(&info.bits_per_sample)
    {
        return Err("FLAC stream must be 48 kHz stereo PCM".into());
    }
    if info
        .samples
        .is_some_and(|declared| declared > MAX_DECODED_FRAMES as u64)
    {
        return Err("FLAC audio stream exceeds maximum supported duration".into());
    }
    // Pass 1: validate every frame and determine exact total_frames while enforcing the cap.
    let mut total_frames = 0usize;
    {
        let mut blocks = reader.blocks();
        let mut buffer = Vec::new();
        while let Some(block) = blocks
            .read_next_or_eof(buffer)
            .map_err(|_| "Corrupt FLAC frame from YuE2 worker")?
        {
            let frames = block.duration() as usize;
            if block.channels() != 2 || frames == 0 {
                return Err("Invalid FLAC block channels or frame count".into());
            }
            total_frames = total_frames
                .checked_add(frames)
                .filter(|&count| count <= MAX_DECODED_FRAMES)
                .ok_or("FLAC audio stream exceeds maximum supported duration")?;
            buffer = block.into_buffer();
        }
    }
    if total_frames == 0 {
        return Err("Empty FLAC audio stream from YuE2 worker".into());
    }

    // Pass 2: bin every decoded frame directly into the fixed 128 output bins (O(1) memory,
    // no short-audio bin gaps).
    let max_scale = ((1u64 << (info.bits_per_sample - 1)) as f32).max(1.0);
    let mut waveform = vec![0.0f32; WAVEFORM_BINS];
    let mut reader = claxon::FlacReader::new(Cursor::new(bytes))
        .map_err(|_| "Invalid FLAC stream from worker")?;
    let mut blocks = reader.blocks();
    let mut buffer = Vec::new();
    let mut frame_index = 0usize;
    while let Some(block) = blocks
        .read_next_or_eof(buffer)
        .map_err(|_| "Corrupt FLAC frame from YuE2 worker")?
    {
        let left = block.channel(0);
        let right = block.channel(1);
        for (&l, &r) in left.iter().zip(right.iter()) {
            let amp = (l.unsigned_abs().max(r.unsigned_abs()) as f32 / max_scale).min(1.0);
            let bin = (frame_index * WAVEFORM_BINS / total_frames).min(WAVEFORM_BINS - 1);
            waveform[bin] = waveform[bin].max(amp);
            frame_index += 1;
        }
        buffer = block.into_buffer();
    }
    let duration_secs = total_frames as f64 / f64::from(SAMPLE_RATE);
    Ok((waveform, duration_secs))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_header_only_oversized_or_corrupt_flac() {
        // Construct a synthetic fLaC STREAMINFO header with 48 kHz stereo and zero frames.
        let mut header_only = Vec::new();
        header_only.extend_from_slice(b"fLaC");
        header_only.push(0x80); // last metadata block, STREAMINFO (0)
        header_only.extend_from_slice(&[0, 0, 34]); // length 34
        let mut info = [0u8; 34];
        // min/max block size = 4096 (0x1000) so claxon parses STREAMINFO cleanly
        info[0] = 0x10;
        info[2] = 0x10;
        // sample_rate = 48000 (0xBB80), channels = 2 (stored as 1), bps = 16 (stored as 15)
        info[10] = 0x0B;
        info[11] = 0xB8;
        info[12] = 0x02;
        info[13] = 0xF0;
        header_only.extend_from_slice(&info);
        let empty_err = decode_stereo_flac(&header_only).unwrap_err();
        assert!(empty_err.contains("Empty FLAC"), "{empty_err}");

        // Declared total samples > 600s * 48kHz (info[13..18] holds 36-bit total_samples)
        let mut huge_declared = header_only.clone();
        huge_declared[8 + 14] = 0xFF;
        let err = decode_stereo_flac(&huge_declared).unwrap_err();
        assert!(err.contains("exceeds maximum supported duration"), "{err}");

        assert!(decode_stereo_flac(b"not a flac").is_err());
    }
}

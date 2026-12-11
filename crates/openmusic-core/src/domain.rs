use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CotMode {
    #[default]
    Full,
    Melody,
    Off,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TrackStatus {
    Queued,
    Planning,
    Semantic,
    Synthesizing,
    Decoding,
    Ready,
    Failed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GenerationMode {
    #[default]
    Create,
    Cover,
    Edit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Track {
    pub id: String,
    pub parent_id: Option<String>,
    pub root_id: String,
    pub version: u32,
    pub title: String,
    pub mode: GenerationMode,
    pub status: TrackStatus,
    pub stage_message: String,
    pub progress: f32,
    pub style: String,
    pub lyrics: String,
    pub abc_score: Option<String>,
    pub chords: Vec<String>,
    pub cot: CotMode,
    pub cfg_scale: f32,
    pub seed: u64,
    pub bpm: Option<u32>,
    pub duration_secs: Option<f64>,
    pub sample_rate: Option<u32>,
    pub engine: String,
    pub audio_url: Option<String>,
    pub waveform: Vec<f32>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResponse {
    pub status: String,
    pub version: String,
    pub engine: EngineInfo,
    pub feature_flags: FeatureFlags,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EngineInfo {
    pub active: String,
    pub yue2_configured: bool,
    pub yue2_reachable: bool,
    pub yue2_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FeatureFlags {
    pub agentic_edit: bool,
    pub cover_mode: bool,
    pub ab_compare: bool,
    pub yue2_remote: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Preset {
    pub id: String,
    pub name: String,
    pub description: String,
    pub style: String,
    pub lyrics: String,
    pub cot: CotMode,
    pub bpm: u32,
    pub tags: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct GenerateTrackRequest {
    pub title: Option<String>,
    #[serde(default)]
    pub mode: GenerationMode,
    pub style: String,
    pub lyrics: String,
    #[serde(default)]
    pub cot: CotMode,
    #[serde(default = "default_cfg_scale")]
    pub cfg_scale: f32,
    pub seed: Option<u64>,
    pub abc_score: Option<String>,
    pub duration_hint_secs: Option<f64>,
}

fn default_cfg_scale() -> f32 {
    1.0
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct BranchTrackRequest {
    pub title: Option<String>,
    pub style: Option<String>,
    pub lyrics: Option<String>,
    pub abc_score: Option<String>,
    pub cot: Option<CotMode>,
    pub cfg_scale: Option<f32>,
    pub seed: Option<u64>,
    pub edit_instruction: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ValidateAbcRequest {
    pub abc_score: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ValidateAbcResponse {
    pub valid: bool,
    pub bpm: Option<u32>,
    pub key: Option<String>,
    pub meter: Option<String>,
    pub note_count: usize,
    pub chords: Vec<String>,
    pub estimated_duration_secs: Option<f64>,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackResponse {
    pub track: Track,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TracksResponse {
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TrackDetailResponse {
    pub track: Track,
    pub lineage: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PresetsResponse {
    pub presets: Vec<Preset>,
}

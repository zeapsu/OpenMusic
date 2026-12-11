#![cfg_attr(not(test), deny(clippy::unwrap_used, clippy::expect_used))]

mod config;
mod engine;
mod error;
mod http;
mod presets;
mod storage;

use std::sync::Arc;

use openmusic_core::{
    CotMode, Track, TrackResponse, TrackStatus, abc::parse_abc, planner::plan_abc_for_duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast};

pub use config::{AppConfig, EngineKind};
pub use error::AppError;
pub use http::build_router;

use engine::{GenerationJob, InferenceEngine, SynthPreviewEngine, Yue2HttpEngine};
use storage::{Store, timestamp};

pub const MAX_QUEUED_JOBS: usize = 16;

#[derive(Debug, Clone)]
pub(crate) enum StudioEvent {
    TrackUpdate(Box<TrackResponse>),
    TrackDeleted { id: String },
}

#[derive(Clone)]
pub struct AppState {
    config: Arc<AppConfig>,
    store: Store,
    events: broadcast::Sender<StudioEvent>,
    engine: Arc<dyn InferenceEngine>,
    worker: Option<Yue2HttpEngine>,
    jobs: Arc<Semaphore>,
    queue_slots: Arc<Semaphore>,
}

impl AppState {
    pub async fn new(config: AppConfig) -> Result<Self, AppError> {
        config.validate().map_err(AppError::bad_request)?;
        let worker = config
            .worker_url()
            .map_err(AppError::bad_request)?
            .as_ref()
            .map(|url| Yue2HttpEngine::new(url, config.yue2_timeout))
            .transpose()?;
        let engine: Arc<dyn InferenceEngine> = match (&worker, config.engine) {
            (Some(worker), EngineKind::Yue2) => Arc::new(worker.clone()),
            _ => Arc::new(SynthPreviewEngine),
        };
        let store = Store::open(config.data_dir.clone()).await?;
        let (events, _) = broadcast::channel(128);
        Ok(Self {
            config: Arc::new(config),
            store,
            events,
            engine,
            worker,
            jobs: Arc::new(Semaphore::new(1)),
            queue_slots: Arc::new(Semaphore::new(MAX_QUEUED_JOBS)),
        })
    }

    pub(crate) fn try_reserve_slot(&self) -> Result<OwnedSemaphorePermit, AppError> {
        Arc::clone(&self.queue_slots)
            .try_acquire_owned()
            .map_err(|_| {
                AppError::too_many_requests("Generation queue is full; please wait and try again")
            })
    }

    fn enqueue(
        &self,
        track: &Track,
        duration_hint: f64,
        edit_instruction: Option<String>,
        queue_permit: OwnedSemaphorePermit,
    ) {
        let track = track.clone();
        let _ = self
            .events
            .send(StudioEvent::TrackUpdate(Box::new(TrackResponse {
                track: track.clone(),
            })));
        let render_abc = track
            .abc_score
            .as_ref()
            .filter(|abc| !abc.trim().is_empty())
            .cloned();
        let job = GenerationJob {
            track,
            duration_hint,
            edit_instruction,
            render_abc,
        };
        let state = self.clone();
        tokio::spawn(async move {
            let _queue_permit = queue_permit;
            let Ok(_permit) = state.jobs.acquire().await else {
                return;
            };
            let track_id = job.track.id.clone();
            let fallback_track = job.track.clone();
            let runner_state = state.clone();
            let outcome = tokio::spawn(async move {
                let mut job = job;
                let res = runner_state.run_job(&mut job).await;
                (job.track, res)
            })
            .await;
            let (mut track, error) = match outcome {
                Ok((_, Ok(()))) => return,
                Ok((track, Err(error))) => (track, error),
                Err(join_error) => {
                    eprintln!("Generation task for {track_id} panicked: {join_error}");
                    let latest = state
                        .store
                        .call({
                            let id = track_id.clone();
                            move |db| db.get(&id)
                        })
                        .await
                        .unwrap_or(fallback_track);
                    (latest, "Generation failed unexpectedly".to_string())
                }
            };
            let progress = track.progress;
            change_status(
                &mut track,
                TrackStatus::Failed,
                "Generation failed",
                progress,
            );
            track.error = Some(error);
            track.audio_url = None;
            if let Err(error) = state.publish(&track).await {
                eprintln!("Could not record job failure for {}: {error}", track.id);
            }
        });
    }

    async fn run_job(&self, job: &mut GenerationJob) -> Result<(), String> {
        if !self
            .advance(
                &mut job.track,
                TrackStatus::Planning,
                "Planning the score",
                0.15,
            )
            .await?
        {
            return Ok(());
        }
        if self.config.engine == EngineKind::Synth && job.render_abc.is_none() {
            let track = &mut job.track;
            let abc = plan_abc_for_duration(
                &track.title,
                &track.style,
                &track.lyrics,
                track.cot,
                track.seed,
                job.duration_hint,
            );
            let score = parse_abc(&abc)?;
            track.bpm = Some(score.bpm);
            if track.cot == CotMode::Off {
                // Keep internal synth rendering score private; direct mode publishes no plan.
                track.chords = vec![];
                track.abc_score = Some(String::new());
            } else {
                track.chords = score.chords();
                track.abc_score = Some(abc.clone());
            }
            job.render_abc = Some(abc);
        }
        if !self
            .advance(
                &mut job.track,
                TrackStatus::Semantic,
                "Arranging the music",
                0.35,
            )
            .await?
            || !self
                .advance(
                    &mut job.track,
                    TrackStatus::Synthesizing,
                    "Generating audio",
                    0.60,
                )
                .await?
        {
            return Ok(());
        }
        let audio = self.engine.generate(job).await?;
        if !self
            .advance(
                &mut job.track,
                TrackStatus::Decoding,
                "Preparing audio and waveform",
                0.88,
            )
            .await?
        {
            return Ok(());
        }
        let mut track = job.track.clone();
        change_status(&mut track, TrackStatus::Ready, "Complete", 1.0);
        if track.cot == CotMode::Off {
            track.abc_score = Some(String::new());
            track.chords = vec![];
        } else {
            if audio.abc_score.is_some() {
                track.abc_score = audio.abc_score;
            }
            track.chords = audio.chords;
        }
        track.bpm = audio.bpm;
        track.sample_rate = Some(audio.sample_rate);
        track.duration_secs = Some(audio.duration_secs);
        track.audio_url = Some(format!("/api/v1/tracks/{}/audio", track.id));
        track.waveform = audio.waveform;

        let events = self.events.clone();
        self.store
            .call(move |db| {
                if db.publish_audio(&track, audio.format, &audio.bytes)? {
                    let _ =
                        events.send(StudioEvent::TrackUpdate(Box::new(TrackResponse { track })));
                }
                Ok(())
            })
            .await
            .map_err(|error| error.to_string())
    }

    async fn advance(
        &self,
        track: &mut Track,
        status: TrackStatus,
        message: &str,
        progress: f32,
    ) -> Result<bool, String> {
        change_status(track, status, message, progress);
        if !self
            .publish(track)
            .await
            .map_err(|error| error.to_string())?
        {
            return Ok(false);
        }
        tokio::time::sleep(self.config.stage_delay).await;
        Ok(true)
    }

    async fn publish(&self, track: &Track) -> Result<bool, AppError> {
        let track = track.clone();
        let events = self.events.clone();
        self.store
            .call(move |db| {
                if !db.update(&track)? {
                    return Ok(false);
                }
                let _ = events.send(StudioEvent::TrackUpdate(Box::new(TrackResponse { track })));
                Ok(true)
            })
            .await
    }
}

fn change_status(track: &mut Track, status: TrackStatus, message: &str, progress: f32) {
    track.status = status;
    track.stage_message = message.into();
    track.progress = progress;
    track.updated_at = timestamp();
}

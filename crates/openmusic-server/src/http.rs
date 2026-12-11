use std::{convert::Infallible, io::SeekFrom, time::Duration};

use axum::{
    Json, Router,
    body::Body,
    extract::{Path, Request, State, rejection::JsonRejection},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{get, post},
};
use openmusic_core::{
    BranchTrackRequest, CotMode, EngineInfo, FeatureFlags, GenerateTrackRequest, GenerationMode,
    HealthResponse, PresetsResponse, Track, TrackDetailResponse, TrackResponse, TrackStatus,
    TracksResponse, ValidateAbcRequest, ValidateAbcResponse,
    abc::{parse_abc, validate_abc},
    planner::{apply_edit_instruction, plan_abc},
};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt},
};
use tokio_stream::{
    Stream, StreamExt,
    wrappers::{BroadcastStream, errors::BroadcastStreamRecvError},
};
use tokio_util::io::ReaderStream;
use tower_http::{
    cors::{AllowOrigin, CorsLayer},
    services::{ServeDir, ServeFile},
};
use uuid::Uuid;

use crate::{
    AppError, AppState, EngineKind, StudioEvent,
    config::is_loopback,
    presets,
    storage::{timestamp, validate_track_id},
};

const MAX_TITLE_CHARS: usize = 200;
const MAX_EDIT_INSTRUCTION_CHARS: usize = 1_000;

pub fn build_router(state: AppState) -> Router {
    let routes = Router::new()
        .route("/health", get(health))
        .route("/presets", get(preset_list))
        .route("/tracks", get(tracks))
        .route("/tracks/generate", post(generate))
        .route("/tracks/{id}", get(track).delete(delete_track))
        .route("/tracks/{id}/branch", post(branch))
        .route("/tracks/{id}/audio", get(audio))
        .route("/tracks/{id}/score.abc", get(score))
        .route("/abc/validate", post(validate))
        .route("/events", get(events))
        .fallback(|| async { AppError::not_found("API endpoint not found") })
        .layer(
            CorsLayer::new()
                .allow_methods([Method::GET, Method::HEAD, Method::POST, Method::DELETE])
                .allow_headers([header::CONTENT_TYPE, header::RANGE])
                .expose_headers([
                    header::ACCEPT_RANGES,
                    header::CONTENT_RANGE,
                    header::CONTENT_DISPOSITION,
                ])
                .allow_origin(AllowOrigin::predicate(|origin, _| local_origin(origin))),
        )
        .with_state(state.clone());
    let mut router = Router::new().nest("/api/v1", routes);
    if let Some(dir) = state.config.static_dir.as_ref().filter(|dir| dir.is_dir()) {
        router = router
            .fallback_service(ServeDir::new(dir).fallback(ServeFile::new(dir.join("index.html"))));
    }
    router.layer(middleware::from_fn_with_state(state, enforce_trusted_host))
}

async fn enforce_trusted_host(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, AppError> {
    let Some(raw_host) = request.headers().get(header::HOST) else {
        return Err(AppError::forbidden("Missing Host header"));
    };
    let Ok(host_header) = raw_host.to_str() else {
        return Err(AppError::forbidden("Invalid Host header"));
    };
    if !is_trusted_host(host_header, &state.config.host) {
        return Err(AppError::forbidden("Untrusted Host header"));
    }
    Ok(next.run(request).await)
}

fn is_trusted_host(raw_host: &str, configured_host: &str) -> bool {
    let host_only = if let Some(bracketed) = raw_host.strip_prefix('[') {
        let Some((ipv6, rest)) = bracketed.split_once(']') else {
            return false;
        };
        if !rest.is_empty() && !valid_port_suffix(rest) {
            return false;
        }
        ipv6
    } else if let Some((host, port)) = raw_host.split_once(':') {
        if !valid_port(port) {
            return false;
        }
        host
    } else {
        raw_host
    };
    let normalized = host_only.to_ascii_lowercase();
    let configured = configured_host
        .trim_matches(['[', ']'])
        .to_ascii_lowercase();
    matches!(normalized.as_str(), "127.0.0.1" | "localhost" | "::1")
        || (!configured.is_empty() && normalized == configured)
}

fn valid_port_suffix(rest: &str) -> bool {
    rest.strip_prefix(':').is_some_and(valid_port)
}

fn valid_port(port: &str) -> bool {
    !port.is_empty()
        && port.bytes().all(|byte| byte.is_ascii_digit())
        && port.parse::<u16>().is_ok()
}

fn local_origin(origin: &HeaderValue) -> bool {
    let Some(authority) = origin
        .to_str()
        .ok()
        .and_then(|value| value.strip_prefix("http://"))
    else {
        return false;
    };
    let (host, port) = authority
        .split_once(':')
        .map_or((authority, None), |(host, port)| (host, Some(port)));
    matches!(host, "127.0.0.1" | "localhost") && port.is_none_or(valid_port)
}

async fn health(State(state): State<AppState>) -> Json<HealthResponse> {
    let url = state.config.worker_url().ok().flatten();
    let reachable = match &state.worker {
        Some(worker) => worker.reachable().await,
        None => false,
    };
    Json(HealthResponse {
        status: "ok".into(),
        version: env!("CARGO_PKG_VERSION").into(),
        engine: EngineInfo {
            active: state.engine.name().into(),
            yue2_configured: url.is_some(),
            yue2_reachable: reachable,
            yue2_url: url.as_ref().map(ToString::to_string),
        },
        feature_flags: FeatureFlags {
            agentic_edit: true,
            cover_mode: true,
            ab_compare: true,
            yue2_remote: url.as_ref().is_some_and(|url| !is_loopback(url)),
        },
    })
}

async fn preset_list() -> Json<PresetsResponse> {
    Json(PresetsResponse {
        presets: presets::all(),
    })
}

async fn tracks(State(state): State<AppState>) -> Result<Json<TracksResponse>, AppError> {
    state
        .store
        .call(|db| Ok(Json(TracksResponse { tracks: db.list()? })))
        .await
}

async fn track(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<TrackDetailResponse>, AppError> {
    state
        .store
        .call(move |db| {
            let track = db.get(&id)?;
            let lineage = db.lineage(&track.root_id)?;
            Ok(Json(TrackDetailResponse { track, lineage }))
        })
        .await
}

async fn generate(
    State(state): State<AppState>,
    payload: Result<Json<GenerateTrackRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<TrackResponse>), AppError> {
    let request = json_payload(payload)?;
    if !matches!(request.mode, GenerationMode::Create | GenerationMode::Cover) {
        return Err(AppError::bad_request(
            "Generation mode must be create or cover",
        ));
    }
    let duration_hint = request.duration_hint_secs.unwrap_or(16.0);
    if !(4.0..=300.0).contains(&duration_hint) {
        return Err(AppError::bad_request(
            "duration_hint_secs must be within 4..=300",
        ));
    }
    let mut track = queued_track(request, None, &state)?;
    let queue_permit = state.try_reserve_slot()?;
    let job_state = state.clone();
    let track = state
        .store
        .call(move |db| {
            db.insert(&mut track)?;
            job_state.enqueue(&track, duration_hint, None, queue_permit);
            Ok(track)
        })
        .await?;
    Ok(accepted(track))
}

async fn branch(
    State(state): State<AppState>,
    Path(id): Path<String>,
    payload: Result<Json<BranchTrackRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<TrackResponse>), AppError> {
    let request = json_payload(payload)?;
    if let Some(instruction) = &request.edit_instruction
        && instruction.chars().count() > MAX_EDIT_INSTRUCTION_CHARS
    {
        return Err(AppError::bad_request(format!(
            "edit_instruction must be at most {MAX_EDIT_INSTRUCTION_CHARS} characters"
        )));
    }
    let queue_permit = state.try_reserve_slot()?;
    let parent = state.store.call(move |db| db.get(&id)).await?;
    let target_cot = request.cot.unwrap_or(parent.cot);
    let supplied_abc = request
        .abc_score
        .as_ref()
        .filter(|abc| !abc.trim().is_empty())
        .cloned();
    if target_cot == CotMode::Off && supplied_abc.is_some() {
        return Err(AppError::bad_request(
            "abc_score cannot be supplied when cot is off",
        ));
    }
    let explicit_score = supplied_abc
        .as_ref()
        .is_some_and(|abc| Some(abc) != parent.abc_score.as_ref());
    let mut instruction = request
        .edit_instruction
        .filter(|note| !note.trim().is_empty() && !explicit_score);
    let inherited_abc = if target_cot == CotMode::Off {
        None
    } else {
        supplied_abc.or_else(|| {
            parent
                .abc_score
                .as_ref()
                .filter(|abc| !abc.trim().is_empty())
                .cloned()
        })
    };
    let mut generation = GenerateTrackRequest {
        title: request.title.or_else(|| Some(parent.title.clone())),
        mode: GenerationMode::Edit,
        style: request.style.unwrap_or(parent.style.clone()),
        lyrics: request.lyrics.unwrap_or(parent.lyrics.clone()),
        cot: target_cot,
        cfg_scale: request.cfg_scale.unwrap_or(parent.cfg_scale),
        seed: Some(request.seed.unwrap_or(parent.seed)),
        abc_score: inherited_abc,
        duration_hint_secs: None,
    };
    // Perform ABC planning & instruction edits outside the SQLite lock so parser/planner work
    // cannot stall or poison the database mutex.
    if state.config.engine == EngineKind::Synth
        && target_cot != CotMode::Off
        && let Some(instruction_text) = instruction.take()
    {
        let base = generation.abc_score.take().unwrap_or_else(|| {
            plan_abc(
                generation.title.as_deref().unwrap_or_default(),
                &generation.style,
                &generation.lyrics,
                generation.cot,
                generation.seed.unwrap_or(parent.seed),
            )
        });
        generation.abc_score =
            Some(apply_edit_instruction(&base, &instruction_text).map_err(AppError::bad_request)?);
    }
    let mut track = queued_track(generation, Some(&parent), &state)?;
    let job_state = state.clone();
    let track = state
        .store
        .call(move |db| {
            db.insert(&mut track)?;
            job_state.enqueue(&track, 16.0, instruction, queue_permit);
            Ok(track)
        })
        .await?;
    Ok(accepted(track))
}

fn random_seed() -> u64 {
    (Uuid::new_v4().as_u128() as u64) & ((1u64 << 53) - 1)
}

fn accepted(track: Track) -> (StatusCode, Json<TrackResponse>) {
    (StatusCode::ACCEPTED, Json(TrackResponse { track }))
}

fn queued_track(
    request: GenerateTrackRequest,
    parent: Option<&Track>,
    state: &AppState,
) -> Result<Track, AppError> {
    let GenerateTrackRequest {
        title,
        mode,
        style,
        lyrics,
        cot,
        cfg_scale,
        seed,
        abc_score,
        ..
    } = request;
    if let Some(title) = &title
        && title.trim().chars().count() > MAX_TITLE_CHARS
    {
        return Err(AppError::bad_request(format!(
            "title must be at most {MAX_TITLE_CHARS} characters"
        )));
    }
    required_text("style", &style, 1000)?;
    required_text("lyrics", &lyrics, 8000)?;
    if !(0.5..=5.0).contains(&cfg_scale) {
        return Err(AppError::bad_request("cfg_scale must be within 0.5..=5.0"));
    }
    let non_empty_abc = abc_score.filter(|abc| !abc.trim().is_empty());
    if cot == CotMode::Off && non_empty_abc.is_some() {
        return Err(AppError::bad_request(
            "abc_score cannot be supplied when cot is off",
        ));
    }
    let seed = seed.unwrap_or_else(random_seed);
    if state.config.engine == EngineKind::Yue2 {
        if seed > i64::MAX as u64 {
            return Err(AppError::bad_request(
                "seed exceeds the YuE2 worker's maximum",
            ));
        }
        if non_empty_abc
            .as_ref()
            .is_some_and(|score| score.chars().count() > 50_000 || score.contains('\0'))
        {
            return Err(AppError::bad_request(
                "YuE2 requires ABC of at most 50000 characters without NUL bytes",
            ));
        }
    }
    let (chords, bpm) = match &non_empty_abc {
        Some(abc) => {
            let score = parse_abc(abc).map_err(AppError::bad_request)?;
            (score.chords(), Some(score.bpm))
        }
        None => (vec![], None),
    };
    let stored_abc = if cot == CotMode::Off {
        Some(String::new())
    } else {
        non_empty_abc
    };
    let id = format!("trk_{}", Uuid::new_v4().simple());
    let now = timestamp();
    Ok(Track {
        root_id: parent.map_or_else(|| id.clone(), |track| track.root_id.clone()),
        parent_id: parent.map(|track| track.id.clone()),
        id,
        version: 1,
        title: title
            .as_deref()
            .map(str::trim)
            .filter(|title| !title.is_empty())
            .unwrap_or("Untitled")
            .to_owned(),
        mode,
        status: TrackStatus::Queued,
        stage_message: "Queued".into(),
        progress: 0.0,
        style,
        lyrics,
        abc_score: stored_abc,
        chords,
        cot,
        cfg_scale,
        seed,
        bpm,
        duration_secs: None,
        sample_rate: None,
        engine: state.engine.name().into(),
        audio_url: None,
        waveform: vec![],
        error: None,
        created_at: now.clone(),
        updated_at: now,
    })
}

fn required_text(field: &str, value: &str, limit: usize) -> Result<(), AppError> {
    if value.trim().is_empty() || value.chars().count() > limit {
        return Err(AppError::bad_request(format!(
            "{field} must be non-empty and at most {limit} characters"
        )));
    }
    Ok(())
}

fn json_payload<T>(payload: Result<Json<T>, JsonRejection>) -> Result<T, AppError> {
    payload
        .map(|Json(value)| value)
        .map_err(|error| AppError::bad_request(error.body_text()))
}

async fn validate(
    payload: Result<Json<ValidateAbcRequest>, JsonRejection>,
) -> Result<Json<ValidateAbcResponse>, AppError> {
    let payload = json_payload(payload)?;
    Ok(Json(validate_abc(&payload.abc_score)))
}

async fn score(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<impl IntoResponse, AppError> {
    let (id, score) = state
        .store
        .call(move |db| {
            let track = db.get(&id)?;
            let abc = track
                .abc_score
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| AppError::not_found("ABC score is unavailable"))?;
            Ok((id, abc))
        })
        .await?;
    Ok((
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8".into()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{id}.abc\""),
            ),
        ],
        score,
    ))
}

async fn delete_track(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, AppError> {
    let deleted_id = id.clone();
    state.store.call(move |db| db.delete(&id)).await?;
    let _ = state
        .events
        .send(StudioEvent::TrackDeleted { id: deleted_id });
    Ok(StatusCode::NO_CONTENT)
}

async fn audio(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    validate_track_id(&id)?;
    let (file, length, format) = state.store.call(move |db| db.open_audio(&id)).await?;
    let mut file = File::from_std(file);
    let (status, start, count, range) = if let Some(request) = headers.get(header::RANGE) {
        let Some((start, end)) = request
            .to_str()
            .ok()
            .and_then(|range| byte_range(range, length))
        else {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [
                    (header::ACCEPT_RANGES, "bytes".into()),
                    (header::CONTENT_RANGE, format!("bytes */{length}")),
                ],
            )
                .into_response());
        };
        (
            StatusCode::PARTIAL_CONTENT,
            start,
            end - start + 1,
            Some(format!("bytes {start}-{end}/{length}")),
        )
    } else {
        (StatusCode::OK, 0, length, None)
    };
    if start != 0 {
        file.seek(SeekFrom::Start(start)).await?;
    }
    let mut response = (
        status,
        [
            (header::ACCEPT_RANGES, "bytes".into()),
            (header::CONTENT_TYPE, format.content_type().into()),
            (header::CONTENT_LENGTH, count.to_string()),
        ],
        Body::from_stream(ReaderStream::new(file.take(count))),
    )
        .into_response();
    if let Some(range) = range {
        response.headers_mut().insert(
            header::CONTENT_RANGE,
            HeaderValue::from_str(&range).map_err(AppError::internal)?,
        );
    }
    Ok(response)
}

fn byte_range(raw: &str, len: u64) -> Option<(u64, u64)> {
    let (unit, raw) = raw.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") || len == 0 {
        return None;
    }
    let (start, end) = raw.split_once('-')?;
    let last = len - 1;
    let number = |value: &str| {
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            None
        } else {
            value.parse::<u64>().ok()
        }
    };
    if start.is_empty() {
        let suffix = number(end)?;
        return (suffix != 0).then_some((len.saturating_sub(suffix), last));
    }
    let start = number(start)?;
    let end = if end.is_empty() {
        last
    } else {
        number(end)?.min(last)
    };
    (start <= end).then_some((start, end))
}

async fn events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let stream = BroadcastStream::new(state.events.subscribe()).filter_map(|item| match item {
        Ok(StudioEvent::TrackUpdate(track)) => Event::default()
            .event("track_update")
            .json_data(track)
            .ok()
            .map(Ok),
        Ok(StudioEvent::TrackDeleted { id }) => Event::default()
            .event("track_deleted")
            .json_data(serde_json::json!({ "id": id }))
            .ok()
            .map(Ok),
        Err(BroadcastStreamRecvError::Lagged(_)) => Event::default()
            .event("resync")
            .json_data(serde_json::json!({ "reason": "lagged" }))
            .ok()
            .map(Ok),
    });
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keep-alive"),
    )
}

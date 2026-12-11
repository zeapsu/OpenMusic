use std::{path::Path, time::Duration};

use axum::{
    Json, Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use openmusic_core::{
    GenerationMode, HealthResponse, PresetsResponse, Track, TrackDetailResponse, TrackResponse,
    TrackStatus, TracksResponse, ValidateAbcResponse, abc::parse_abc, synth::render_wav,
};
use openmusic_server::{AppConfig, AppState, EngineKind, build_router};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::{net::TcpListener, time::timeout};
use tokio_stream::StreamExt;
use tower::ServiceExt;

const PREFIX: &str = "/api/v1";
const ABC: &str = "X:1\nT:Original\nM:4/4\nL:1/8\nQ:1/4=96\nK:C\n\"C\" C2 E2 G2 c2 |]";
const BODY_LIMIT: usize = 8 * 1024 * 1024;

async fn test_app(dir: &Path) -> Router {
    build_router(AppState::new(config(dir)).await.unwrap())
}

fn config(dir: &Path) -> AppConfig {
    AppConfig {
        data_dir: dir.to_owned(),
        stage_delay: Duration::ZERO,
        ..AppConfig::default()
    }
}

async fn request(
    app: &Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    headers: &[(&str, &str)],
) -> Response {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("{PREFIX}{path}"));
    let mut has_host = false;
    for &(name, value) in headers {
        if name.eq_ignore_ascii_case("host") {
            has_host = true;
        }
        request = request.header(name, value);
    }
    if !has_host {
        request = request.header(header::HOST, "127.0.0.1:8787");
    }
    let body = body.map_or_else(Body::empty, |value| Body::from(value.to_string()));
    app.clone()
        .oneshot(
            request
                .header(header::CONTENT_TYPE, "application/json")
                .body(body)
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn read<T: DeserializeOwned>(response: Response, status: StatusCode) -> T {
    let actual = response.status();
    let body = to_bytes(response.into_body(), BODY_LIMIT).await.unwrap();
    assert_eq!(actual, status, "{}", String::from_utf8_lossy(&body));
    serde_json::from_slice(&body).unwrap()
}

async fn detail(app: &Router, id: &str) -> TrackDetailResponse {
    read(
        request(app, "GET", &format!("/tracks/{id}"), None, &[]).await,
        StatusCode::OK,
    )
    .await
}

async fn settled(app: &Router, id: &str) -> Track {
    timeout(Duration::from_secs(10), async {
        loop {
            let track = detail(app, id).await.track;
            if matches!(track.status, TrackStatus::Ready | TrackStatus::Failed) {
                return track;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("track should complete")
}

fn create_body() -> Value {
    json!({
        "title": "Tonight Awake", "style": "Nu-disco, 110 BPM",
        "lyrics": "[Verse]\nPassing windows", "seed": 42,
        "duration_hint_secs": 4,
    })
}

#[tokio::test]
async fn create_sse_play_download_branch_and_delete() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path()).await;
    let stream = request(&app, "GET", "/events", None, &[]).await;
    assert_eq!(stream.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut stream = stream.into_body().into_data_stream();
    let queued: TrackResponse = read(
        request(&app, "POST", "/tracks/generate", Some(create_body()), &[]).await,
        StatusCode::ACCEPTED,
    )
    .await;
    assert_eq!(queued.track.status, TrackStatus::Queued);
    assert_eq!(queued.track.id, queued.track.root_id);
    assert_eq!(queued.track.version, 1);
    assert!(queued.track.audio_url.is_none());
    let id = queued.track.id;

    let stages = timeout(Duration::from_secs(10), async {
        let mut statuses = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.unwrap();
            let event = std::str::from_utf8(&chunk).unwrap();
            let mut lines = event.lines();
            assert_eq!(lines.next(), Some("event: track_update"));
            let update: TrackResponse =
                serde_json::from_str(lines.next().unwrap().strip_prefix("data: ").unwrap())
                    .unwrap();
            if update.track.id == id {
                statuses.push(update.track.status);
                if update.track.status == TrackStatus::Ready {
                    break;
                }
            }
        }
        statuses
    })
    .await
    .unwrap();
    assert_eq!(
        stages,
        [
            TrackStatus::Queued,
            TrackStatus::Planning,
            TrackStatus::Semantic,
            TrackStatus::Synthesizing,
            TrackStatus::Decoding,
            TrackStatus::Ready,
        ]
    );
    let ready = detail(&app, &id).await.track;
    assert_eq!(ready.progress, 1.0);
    assert_eq!(ready.bpm, Some(110));
    assert_eq!(ready.sample_rate, Some(48_000));
    assert_eq!(ready.waveform.len(), 128);
    assert!(ready.waveform.iter().any(|&peak| peak > 0.0));
    let track_path = format!("/tracks/{id}");
    let audio_path = format!("{track_path}/audio");
    assert_eq!(ready.audio_url, Some(format!("{PREFIX}{audio_path}")));
    let audio = request(&app, "GET", &audio_path, None, &[("range", "bytes=0-43")]).await;
    assert_eq!(audio.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(audio.headers()[header::CONTENT_TYPE], "audio/wav");
    assert_eq!(audio.headers()[header::ACCEPT_RANGES], "bytes");
    assert_eq!(audio.headers()[header::CONTENT_LENGTH], "44");
    let content_range = audio.headers()[header::CONTENT_RANGE]
        .to_str()
        .unwrap()
        .to_owned();
    let body = to_bytes(audio.into_body(), BODY_LIMIT).await.unwrap();
    assert_eq!(body.len(), 44);
    assert_eq!(&body[..4], b"RIFF");
    let total_bytes = u32::from_le_bytes(body[4..8].try_into().unwrap()) + 8;
    assert_eq!(content_range, format!("bytes 0-43/{total_bytes}"));
    let end = request(&app, "GET", &audio_path, None, &[("range", "bytes=-7")]).await;
    assert_eq!(end.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(end.headers()[header::CONTENT_LENGTH], "7");
    let invalid = request(
        &app,
        "GET",
        &audio_path,
        None,
        &[("range", "bytes=99999999-")],
    )
    .await;
    assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(
        invalid.headers()[header::CONTENT_RANGE],
        format!("bytes */{total_bytes}")
    );

    let score = request(&app, "GET", &format!("{track_path}/score.abc"), None, &[]).await;
    assert_eq!(score.status(), StatusCode::OK);
    assert_eq!(
        score.headers()[header::CONTENT_TYPE],
        "text/plain; charset=utf-8"
    );
    assert_eq!(
        score.headers()[header::CONTENT_DISPOSITION],
        format!("attachment; filename=\"{id}.abc\"")
    );
    let score = to_bytes(score.into_body(), BODY_LIMIT).await.unwrap();
    assert_eq!(
        score.as_ref(),
        ready.abc_score.as_deref().unwrap().as_bytes()
    );

    let branch: TrackResponse = read(
        request(
            &app,
            "POST",
            &format!("{track_path}/branch"),
            Some(json!({"title": "Jazz edit", "edit_instruction": "Jazz, transpose +2, 140 BPM"})),
            &[],
        )
        .await,
        StatusCode::ACCEPTED,
    )
    .await;
    let branch = settled(&app, &branch.track.id).await;
    assert_eq!(branch.status, TrackStatus::Ready, "{:?}", branch.error);
    assert_eq!(branch.mode, GenerationMode::Edit);
    assert_eq!(branch.parent_id, Some(id.clone()));
    assert_eq!(branch.root_id, id);
    assert_eq!(branch.version, 2);
    assert_eq!(branch.bpm, Some(140));
    assert!(branch.chords.iter().any(|chord| chord.contains('7')));
    let lineage = detail(&app, &branch.id).await.lineage;
    assert_eq!(
        lineage
            .iter()
            .map(|track| track.version)
            .collect::<Vec<_>>(),
        [1, 2]
    );

    assert!(
        temp.path()
            .join("audio")
            .join(format!("{id}.wav"))
            .is_file()
    );
    let deleted = request(&app, "DELETE", &track_path, None, &[]).await;
    assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
    // Verify SSE emitted track_deleted for the deleted track.
    let saw_deleted = timeout(Duration::from_secs(5), async {
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.unwrap();
            let event = std::str::from_utf8(&chunk).unwrap();
            if event.contains("event: track_deleted") && event.contains(&id) {
                return true;
            }
        }
        false
    })
    .await
    .unwrap();
    assert!(saw_deleted);
    assert!(!temp.path().join("audio").join(format!("{id}.wav")).exists());
    assert_eq!(
        request(&app, "GET", &audio_path, None, &[]).await.status(),
        StatusCode::NOT_FOUND
    );
    drop(stream);
    drop(app);

    let reopened = test_app(temp.path()).await;
    assert_eq!(
        request(&reopened, "GET", &track_path, None, &[])
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    let remaining: TracksResponse = read(
        request(&reopened, "GET", "/tracks", None, &[]).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(remaining.tracks.len(), 1);
    assert_eq!(remaining.tracks[0].id, branch.id);
    assert_eq!(remaining.tracks[0].status, TrackStatus::Ready);
}

#[tokio::test]
async fn validates_requests_and_reports_missing_resources() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path()).await;
    let health: HealthResponse = read(
        request(
            &app,
            "GET",
            "/health",
            None,
            &[("origin", "http://localhost:5173")],
        )
        .await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(health.engine.active, "synth-preview");
    assert!(!health.engine.yue2_configured);
    let presets: PresetsResponse = read(
        request(&app, "GET", "/presets", None, &[]).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(presets.presets.len(), 5);
    assert!(
        presets
            .presets
            .iter()
            .any(|preset| preset.name == "Midnight Jazz-Funk Cover")
    );
    let good: ValidateAbcResponse = read(
        request(
            &app,
            "POST",
            "/abc/validate",
            Some(json!({"abc_score": ABC})),
            &[],
        )
        .await,
        StatusCode::OK,
    )
    .await;
    assert!(good.valid);
    assert_eq!(good.note_count, 4);
    let bad: ValidateAbcResponse = read(
        request(
            &app,
            "POST",
            "/abc/validate",
            Some(json!({"abc_score": "Q:0\nC"})),
            &[],
        )
        .await,
        StatusCode::OK,
    )
    .await;
    assert!(!bad.valid);
    assert!(!bad.errors.is_empty());

    for (field, invalid) in [
        ("title", json!("T".repeat(201))),
        ("style", json!(" ")),
        ("style", json!("🪕".repeat(1001))),
        ("lyrics", json!("")),
        ("lyrics", json!("x".repeat(8001))),
        ("cfg_scale", json!(5.1)),
        ("duration_hint_secs", json!(0)),
        ("mode", json!("edit")),
        ("abc_score", json!("K:C\nC/0")),
    ] {
        let mut body = create_body();
        body[field] = invalid;
        let response: Value = read(
            request(&app, "POST", "/tracks/generate", Some(body), &[]).await,
            StatusCode::BAD_REQUEST,
        )
        .await;
        assert!(response["error"].is_string(), "{field}");
    }
    assert_eq!(
        request(&app, "POST", "/abc/validate", Some(json!({})), &[])
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
    for (method, path) in [
        ("GET", "/tracks/trk_404"),
        ("GET", "/tracks/trk_404/audio"),
        ("GET", "/tracks/trk_404/score.abc"),
        ("POST", "/tracks/trk_404/branch"),
        ("DELETE", "/tracks/trk_404"),
        ("GET", "/tracks/trk_x%2F..%2Foutside/audio"),
    ] {
        assert_eq!(
            request(&app, method, path, Some(json!({})), &[])
                .await
                .status(),
            StatusCode::NOT_FOUND
        );
    }
    let allowed = request(
        &app,
        "OPTIONS",
        "/tracks/generate",
        None,
        &[
            ("origin", "http://127.0.0.1:5173"),
            ("access-control-request-method", "POST"),
        ],
    )
    .await;
    assert_eq!(
        allowed.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN],
        "http://127.0.0.1:5173"
    );
    let denied = request(
        &app,
        "GET",
        "/presets",
        None,
        &[("origin", "http://localhost.example:5173")],
    )
    .await;
    assert!(
        denied
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
            .is_none()
    );
}

#[tokio::test]
async fn serves_spa_fallback_without_masking_missing_api_routes() {
    let temp = tempfile::tempdir().unwrap();
    let static_dir = temp.path().join("dist");
    std::fs::create_dir(&static_dir).unwrap();
    std::fs::write(static_dir.join("index.html"), "<html>OpenMusic</html>").unwrap();
    std::fs::write(static_dir.join("studio.js"), "const studio = true;").unwrap();
    let app = build_router(
        AppState::new(AppConfig {
            static_dir: Some(static_dir),
            ..config(temp.path())
        })
        .await
        .unwrap(),
    );
    for (uri, contents) in [
        ("/studio.js", "const studio = true;"),
        ("/settings", "<html>OpenMusic</html>"),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::get(uri)
                    .header(header::HOST, "127.0.0.1:8787")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            to_bytes(response.into_body(), BODY_LIMIT).await.unwrap(),
            contents
        );
    }
    // Foreign Host header must be rejected on both static and API routes (DNS rebinding guard).
    let rebind_static = app
        .clone()
        .oneshot(
            Request::get("/studio.js")
                .header(header::HOST, "attacker.example:8787")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(rebind_static.status(), StatusCode::FORBIDDEN);
    let rebind_api = request(
        &app,
        "GET",
        "/tracks",
        None,
        &[("host", "attacker.example")],
    )
    .await;
    assert_eq!(rebind_api.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        request(&app, "GET", "/missing", None, &[]).await.status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn enforces_cot_off_semantics_and_edit_instruction_limits() {
    let temp = tempfile::tempdir().unwrap();
    let app = test_app(temp.path()).await;

    // Reject explicit abc_score with cot="off".
    let mut bad_off = create_body();
    bad_off["cot"] = json!("off");
    bad_off["abc_score"] = json!(ABC);
    assert_eq!(
        request(&app, "POST", "/tracks/generate", Some(bad_off), &[])
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Direct generation with cot="off" succeeds with empty abc_score and playable WAV.
    let mut direct = create_body();
    direct["cot"] = json!("off");
    let created: TrackResponse = read(
        request(&app, "POST", "/tracks/generate", Some(direct), &[]).await,
        StatusCode::ACCEPTED,
    )
    .await;
    let ready = settled(&app, &created.track.id).await;
    assert_eq!(ready.status, TrackStatus::Ready, "{:?}", ready.error);
    assert_eq!(ready.abc_score.as_deref(), Some(""));
    assert!(ready.chords.is_empty());
    assert!(ready.audio_url.is_some());
    assert_eq!(
        request(
            &app,
            "GET",
            &format!("/tracks/{}/score.abc", ready.id),
            None,
            &[],
        )
        .await
        .status(),
        StatusCode::NOT_FOUND
    );

    // Scored parent branched with cot="off" must NOT inherit parent's ABC score.
    let scored: TrackResponse = read(
        request(&app, "POST", "/tracks/generate", Some(create_body()), &[]).await,
        StatusCode::ACCEPTED,
    )
    .await;
    let scored_ready = settled(&app, &scored.track.id).await;
    assert!(!scored_ready.abc_score.as_deref().unwrap_or("").is_empty());

    // Oversized edit_instruction must be rejected with 400.
    assert_eq!(
        request(
            &app,
            "POST",
            &format!("/tracks/{}/branch", scored_ready.id),
            Some(json!({ "edit_instruction": "a".repeat(1001) })),
            &[],
        )
        .await
        .status(),
        StatusCode::BAD_REQUEST
    );

    let off_branch: TrackResponse = read(
        request(
            &app,
            "POST",
            &format!("/tracks/{}/branch", scored_ready.id),
            Some(json!({ "cot": "off" })),
            &[],
        )
        .await,
        StatusCode::ACCEPTED,
    )
    .await;
    let off_branch_ready = settled(&app, &off_branch.track.id).await;
    assert_eq!(
        off_branch_ready.status,
        TrackStatus::Ready,
        "{:?}",
        off_branch_ready.error
    );
    assert_eq!(off_branch_ready.abc_score.as_deref(), Some(""));
    assert!(off_branch_ready.chords.is_empty());
}

#[tokio::test]
async fn bounds_generation_queue_with_429() {
    let temp = tempfile::tempdir().unwrap();
    let app = build_router(
        AppState::new(AppConfig {
            data_dir: temp.path().to_owned(),
            stage_delay: Duration::from_millis(200),
            ..AppConfig::default()
        })
        .await
        .unwrap(),
    );
    let mut accepted_count = 0;
    let mut saw_429 = false;
    for _ in 0..24 {
        let resp = request(&app, "POST", "/tracks/generate", Some(create_body()), &[]).await;
        match resp.status() {
            StatusCode::ACCEPTED => accepted_count += 1,
            StatusCode::TOO_MANY_REQUESTS => {
                saw_429 = true;
                break;
            }
            other => panic!("unexpected status {other}"),
        }
    }
    assert!(accepted_count >= 16);
    assert!(saw_429, "expected 429 Too Many Requests when queue is full");
}

#[tokio::test]
async fn yue2_http_worker_supports_cover_and_agentic_edit_and_records_failures() {
    let worker = Router::new()
        .route("/health", get(|| async { Json(json!({"status":"ok"})) }))
        .route("/generate", post(mock_worker));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let yue2_url = format!("http://localhost:{}", listener.local_addr().unwrap().port())
        .parse()
        .unwrap();
    let worker = tokio::spawn(async { axum::serve(listener, worker).await.unwrap() });
    let temp = tempfile::tempdir().unwrap();
    let app = build_router(
        AppState::new(AppConfig {
            engine: EngineKind::Yue2,
            yue2_url: Some(yue2_url),
            ..config(temp.path())
        })
        .await
        .unwrap(),
    );
    let health: HealthResponse = read(
        request(&app, "GET", "/health", None, &[]).await,
        StatusCode::OK,
    )
    .await;
    assert_eq!(health.engine.active, "yue2");
    assert!(health.engine.yue2_reachable);
    let response: TrackResponse = read(request(&app, "POST", "/tracks/generate", Some(json!({
        "mode":"cover", "style":"Jazz", "lyrics":"[Verse]\nBlue hour", "cot":"melody", "abc_score": ABC,
    })), &[]).await, StatusCode::ACCEPTED).await;
    let cover = settled(&app, &response.track.id).await;
    assert_eq!(cover.status, TrackStatus::Ready, "{:?}", cover.error);
    assert_eq!(cover.mode, GenerationMode::Cover);
    assert_eq!(cover.sample_rate, Some(48_000));
    assert!(cover.waveform.iter().any(|&peak| peak > 0.0));

    let response: TrackResponse = read(
        request(
            &app,
            "POST",
            &format!("/tracks/{}/branch", cover.id),
            Some(json!({
                "edit_instruction": "jazz and transpose +2",
            })),
            &[],
        )
        .await,
        StatusCode::ACCEPTED,
    )
    .await;
    let branch = settled(&app, &response.track.id).await;
    assert_eq!(branch.status, TrackStatus::Ready, "{:?}", branch.error);
    assert_eq!(branch.chords, ["Dmaj7"]);
    assert_eq!(branch.bpm, Some(96));

    let response: TrackResponse = read(
        request(
            &app,
            "POST",
            "/tracks/generate",
            Some(json!({
                "style":"Unserviceable", "lyrics":"Try again",
            })),
            &[],
        )
        .await,
        StatusCode::ACCEPTED,
    )
    .await;
    let failed = settled(&app, &response.track.id).await;
    assert_eq!(failed.status, TrackStatus::Failed);
    assert!(failed.error.unwrap().contains("503"));
    assert!(failed.audio_url.is_none());
    worker.abort();
}

async fn mock_worker(Json(job): Json<Value>) -> (StatusCode, Json<Value>) {
    if job["style"] == "Unserviceable" {
        return (StatusCode::SERVICE_UNAVAILABLE, Json(json!({})));
    }
    if job.get("edit_instruction").is_some() {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "detail": [{"type":"extra_forbidden", "loc":["body","edit_instruction"]}],
            })),
        );
    }
    let abc = job["abc_score"].as_str().unwrap();
    let score = parse_abc(abc).unwrap();
    let wav = render_wav(&score);
    (
        StatusCode::OK,
        Json(json!({
            "job_id": job["job_id"], "abc_score":abc, "chords":score.chords(), "bpm":score.bpm,
            "duration_secs":wav.duration_secs, "sample_rate":48000, "audio_format":"wav",
            "audio_base64": STANDARD.encode(wav.wav),
        })),
    )
}

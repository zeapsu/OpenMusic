use std::{
    collections::HashSet,
    fs::{self, File},
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use openmusic_core::{Track, TrackStatus};
use rusqlite::{Connection, OptionalExtension, params};
use tempfile::NamedTempFile;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::AppError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AudioFormat {
    Wav,
    Flac,
}

impl AudioFormat {
    pub(crate) fn extension(self) -> &'static str {
        match self {
            Self::Wav => "wav",
            Self::Flac => "flac",
        }
    }

    pub(crate) fn content_type(self) -> &'static str {
        match self {
            Self::Wav => "audio/wav",
            Self::Flac => "audio/flac",
        }
    }
}

#[derive(Clone)]
pub(crate) struct Store(Arc<Mutex<Database>>);

pub(crate) struct Database {
    connection: Connection,
    audio_dir: PathBuf,
}

impl Store {
    pub(crate) async fn open(data_dir: PathBuf) -> Result<Self, AppError> {
        tokio::task::spawn_blocking(move || Database::open(&data_dir))
            .await
            .map_err(AppError::internal)?
            .map(|database| Self(Arc::new(Mutex::new(database))))
    }

    pub(crate) async fn call<T, F>(&self, callback: F) -> Result<T, AppError>
    where
        T: Send + 'static,
        F: FnOnce(&mut Database) -> Result<T, AppError> + Send + 'static,
    {
        let database = Arc::clone(&self.0);
        tokio::task::spawn_blocking(move || {
            let mut database = database.lock().map_err(AppError::internal)?;
            callback(&mut database)
        })
        .await
        .map_err(AppError::internal)?
    }
}

impl Database {
    fn open(data_dir: &Path) -> Result<Self, AppError> {
        fs::create_dir_all(data_dir)?;
        let data_dir = data_dir.canonicalize()?;
        let audio_dir = data_dir.join("audio");
        fs::create_dir_all(&audio_dir)?;
        if audio_dir.canonicalize()? != audio_dir {
            return Err(AppError::internal(
                "audio directory must be inside the data directory",
            ));
        }
        let connection = Connection::open(data_dir.join("openmusic.sqlite3"))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.execute_batch(
            "CREATE TABLE IF NOT EXISTS tracks (
                id TEXT PRIMARY KEY, root_id TEXT NOT NULL, version INTEGER NOT NULL,
                created_at TEXT NOT NULL, status TEXT NOT NULL, document TEXT NOT NULL,
                UNIQUE (root_id, version)
             );
             CREATE INDEX IF NOT EXISTS tracks_created ON tracks (created_at DESC);
             CREATE TABLE IF NOT EXISTS lineages (
                root_id TEXT PRIMARY KEY, version INTEGER NOT NULL
             );",
        )?;
        let database = Self {
            connection,
            audio_dir,
        };
        database.fail_interrupted_jobs()?;
        database.reclaim_orphaned_artifacts()?;
        Ok(database)
    }

    fn fail_interrupted_jobs(&self) -> Result<(), AppError> {
        let mut statement = self
            .connection
            .prepare("SELECT document FROM tracks WHERE status NOT IN ('ready', 'failed')")?;
        let pending = documents(statement.query_map([], |row| row.get(0))?)?;
        for mut track in pending {
            track.status = TrackStatus::Failed;
            track.stage_message = "Generation interrupted".into();
            track.error = Some("The server stopped before generation completed".into());
            track.updated_at = timestamp();
            self.update(&track)?;
            self.remove_artifacts(&track.id)?;
        }
        Ok(())
    }

    fn reclaim_orphaned_artifacts(&self) -> Result<(), AppError> {
        let mut statement = self.connection.prepare("SELECT id FROM tracks")?;
        let mut known_ids = HashSet::new();
        for id in statement.query_map([], |row| row.get::<_, String>(0))? {
            known_ids.insert(id?);
        }
        for entry in fs::read_dir(&self.audio_dir)? {
            let entry = entry?;
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else {
                continue;
            };
            let track_id = name
                .strip_suffix(".wav")
                .or_else(|| name.strip_suffix(".flac"));
            let Some(track_id) = track_id else {
                continue;
            };
            if validate_track_id(track_id).is_err() || known_ids.contains(track_id) {
                continue;
            }
            let path = entry.path();
            if let Ok(meta) = path.symlink_metadata()
                && meta.is_file()
                && path.canonicalize().ok().as_deref() == Some(path.as_path())
            {
                let _ = fs::remove_file(&path);
            }
        }
        Ok(())
    }

    pub(crate) fn get(&self, id: &str) -> Result<Track, AppError> {
        validate_track_id(id)?;
        self.connection
            .query_row("SELECT document FROM tracks WHERE id = ?1", [id], |row| {
                row.get::<_, String>(0)
            })
            .optional()?
            .map(|document| serde_json::from_str(&document).map_err(AppError::from))
            .transpose()?
            .ok_or_else(|| AppError::not_found("Track not found"))
    }

    pub(crate) fn list(&self) -> Result<Vec<Track>, AppError> {
        let mut statement = self
            .connection
            .prepare("SELECT document FROM tracks ORDER BY created_at DESC, rowid DESC")?;
        documents(statement.query_map([], |row| row.get(0))?)
    }

    pub(crate) fn lineage(&self, root_id: &str) -> Result<Vec<Track>, AppError> {
        let mut statement = self
            .connection
            .prepare("SELECT document FROM tracks WHERE root_id = ?1 ORDER BY version ASC")?;
        documents(statement.query_map([root_id], |row| row.get(0))?)
    }

    pub(crate) fn insert(&mut self, track: &mut Track) -> Result<(), AppError> {
        let transaction = self.connection.transaction()?;
        track.version = transaction.query_row(
            "INSERT INTO lineages (root_id, version) VALUES (?1, 1)
             ON CONFLICT (root_id) DO UPDATE SET version = version + 1 RETURNING version",
            [&track.root_id],
            |row| row.get(0),
        )?;
        let status = status_name(track.status)?;
        transaction.execute(
            "INSERT INTO tracks (id, root_id, version, created_at, status, document) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![track.id, track.root_id, track.version, track.created_at, status, serde_json::to_string(track)?],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub(crate) fn update(&self, track: &Track) -> Result<bool, AppError> {
        let status = status_name(track.status)?;
        let updated = self.connection.execute(
            "UPDATE tracks SET status = ?1, document = ?2 WHERE id = ?3",
            params![status, serde_json::to_string(track)?, track.id],
        )?;
        Ok(updated != 0)
    }

    pub(crate) fn publish_audio(
        &self,
        track: &Track,
        format: AudioFormat,
        bytes: &[u8],
    ) -> Result<bool, AppError> {
        let exists: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM tracks WHERE id = ?1)",
            [&track.id],
            |row| row.get(0),
        )?;
        if !exists {
            return Ok(false);
        }
        let path = audio_path(&self.audio_dir, &track.id, format)?;
        let mut file = NamedTempFile::new_in(&self.audio_dir)?;
        file.write_all(bytes)?;
        file.as_file().sync_all()?;
        file.persist(&path)
            .map_err(|error| AppError::from(error.error))?;
        let updated = self.update(track);
        if !matches!(updated, Ok(true)) {
            let _ = fs::remove_file(path);
        }
        updated
    }

    pub(crate) fn open_audio(&self, id: &str) -> Result<(File, u64, AudioFormat), AppError> {
        if self.get(id)?.status != TrackStatus::Ready {
            return Err(AppError::not_found("Track audio is unavailable"));
        }
        for format in [AudioFormat::Wav, AudioFormat::Flac] {
            let path = audio_path(&self.audio_dir, id, format)?;
            match File::open(path) {
                Ok(file) => {
                    let length = file.metadata()?.len();
                    return Ok((file, length, format));
                }
                Err(error) if error.kind() == ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        Err(AppError::not_found("Track audio is unavailable"))
    }

    pub(crate) fn delete(&mut self, id: &str) -> Result<(), AppError> {
        let track = self.get(id)?;
        let transaction = self.connection.transaction()?;
        transaction.execute("DELETE FROM tracks WHERE id = ?1", [id])?;
        transaction.execute(
            "DELETE FROM lineages WHERE root_id = ?1 AND NOT EXISTS (SELECT 1 FROM tracks WHERE root_id = ?1)",
            [&track.root_id],
        )?;
        // Commit the logical deletion first so a crash can never leave a Ready track without
        // its audio file. Any unlinked artifact after a crash is reclaimed on startup.
        transaction.commit()?;
        if let Err(error) = self.remove_artifacts(id) {
            eprintln!("Warning: could not remove audio artifacts for deleted track {id}: {error}");
        }
        Ok(())
    }

    fn remove_artifacts(&self, id: &str) -> Result<(), AppError> {
        for format in [AudioFormat::Wav, AudioFormat::Flac] {
            let path = audio_path(&self.audio_dir, id, format)?;
            match fs::remove_file(path) {
                Err(error) if error.kind() != ErrorKind::NotFound => return Err(error.into()),
                _ => {}
            }
        }
        Ok(())
    }
}

fn documents(rows: impl Iterator<Item = rusqlite::Result<String>>) -> Result<Vec<Track>, AppError> {
    rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
}

fn status_name(status: TrackStatus) -> Result<String, AppError> {
    Ok(serde_json::to_string(&status)?.trim_matches('"').to_owned())
}

fn audio_path(audio_dir: &Path, id: &str, format: AudioFormat) -> Result<PathBuf, AppError> {
    validate_track_id(id)?;
    if audio_dir.canonicalize()? != audio_dir {
        return Err(AppError::internal(
            "audio directory resolved outside its configured path",
        ));
    }
    let path = audio_dir.join(format!("{id}.{}", format.extension()));
    match path.symlink_metadata() {
        Ok(metadata) if !metadata.is_file() || path.canonicalize()? != path => Err(
            AppError::internal("audio artifact must be a regular file inside the audio directory"),
        ),
        Ok(_) => Ok(path),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(path),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn validate_track_id(id: &str) -> Result<(), AppError> {
    if id.strip_prefix("trk_").is_some_and(|tail| {
        (1..=64).contains(&tail.len())
            && tail
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
    }) {
        Ok(())
    } else {
        Err(AppError::not_found("Track not found"))
    }
}

pub(crate) fn timestamp() -> String {
    // Fixed-precision, UTC timestamps preserve chronological order in SQLite text columns.
    OffsetDateTime::now_utc()
        .replace_nanosecond(0)
        .ok()
        .and_then(|value| value.format(&Rfc3339).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_malformed_ids_and_symlink_artifacts() {
        for id in [
            "trk_",
            "trk_UPPER",
            "trk_../outside",
            "trk_x/y",
            "track123",
            "trk_é",
        ] {
            assert!(validate_track_id(id).is_err());
        }
        assert!(validate_track_id("trk_001abc").is_ok());
        #[cfg(unix)]
        {
            let temp = tempfile::tempdir().unwrap();
            let audio = temp.path().join("audio");
            fs::create_dir(&audio).unwrap();
            let outside = temp.path().join("outside");
            fs::write(&outside, b"private").unwrap();
            std::os::unix::fs::symlink(outside, audio.join("trk_abc.wav")).unwrap();
            assert!(
                audio_path(&audio.canonicalize().unwrap(), "trk_abc", AudioFormat::Wav).is_err()
            );
        }
    }

    #[test]
    fn startup_reclaims_orphaned_audio_artifacts() {
        let temp = tempfile::tempdir().unwrap();
        let audio_dir = temp.path().join("audio");
        fs::create_dir_all(&audio_dir).unwrap();
        let orphan = audio_dir.join("trk_orphan123.wav");
        fs::write(&orphan, b"stale").unwrap();
        let non_track = audio_dir.join("notes.txt");
        fs::write(&non_track, b"keep").unwrap();

        let _db = Database::open(temp.path()).unwrap();
        assert!(!orphan.exists());
        assert!(non_track.exists());
    }
}

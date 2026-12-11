use std::{
    env,
    net::{Ipv4Addr, Ipv6Addr},
    path::PathBuf,
    time::Duration,
};

use reqwest::Url;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum EngineKind {
    #[default]
    Synth,
    Yue2,
}

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: PathBuf,
    pub engine: EngineKind,
    pub yue2_url: Option<Url>,
    pub allow_remote_yue2: bool,
    pub yue2_timeout: Duration,
    pub static_dir: Option<PathBuf>,
    pub stage_delay: Duration,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".into(),
            port: 8787,
            data_dir: "./data".into(),
            engine: EngineKind::Synth,
            yue2_url: None,
            allow_remote_yue2: false,
            yue2_timeout: Duration::from_secs(900),
            static_dir: None,
            stage_delay: Duration::from_millis(180),
        }
    }
}

impl AppConfig {
    pub fn from_env() -> Result<Self, String> {
        let defaults = Self::default();
        let config = Self {
            host: env::var("OPENMUSIC_HOST").unwrap_or(defaults.host),
            port: env::var("OPENMUSIC_PORT").map_or(Ok(defaults.port), |value| {
                value
                    .parse()
                    .map_err(|_| "OPENMUSIC_PORT must be a valid port")
            })?,
            data_dir: env::var_os("OPENMUSIC_DATA_DIR").map_or(defaults.data_dir, PathBuf::from),
            engine: match env::var("OPENMUSIC_ENGINE").as_deref().unwrap_or("synth") {
                "synth" => EngineKind::Synth,
                "yue2" => EngineKind::Yue2,
                _ => return Err("OPENMUSIC_ENGINE must be synth or yue2".into()),
            },
            yue2_url: env::var("OPENMUSIC_YUE2_URL")
                .ok()
                .filter(|value| !value.is_empty())
                .map(|value| Url::parse(&value).map_err(|_| "OPENMUSIC_YUE2_URL is invalid"))
                .transpose()?,
            allow_remote_yue2: env::var("OPENMUSIC_ALLOW_REMOTE_YUE2").as_deref() == Ok("1"),
            yue2_timeout: env::var("OPENMUSIC_YUE2_TIMEOUT_SECS").map_or(
                Ok(defaults.yue2_timeout),
                |value| {
                    value
                        .parse::<u64>()
                        .ok()
                        .filter(|secs| (5..=3600).contains(secs))
                        .map(Duration::from_secs)
                        .ok_or("OPENMUSIC_YUE2_TIMEOUT_SECS must be within 5..=3600")
                },
            )?,
            static_dir: env::var_os("OPENMUSIC_STATIC_DIR")
                .filter(|value| !value.is_empty())
                .map(Into::into),
            stage_delay: env::var("OPENMUSIC_STAGE_DELAY_MS").map_or(
                Ok(defaults.stage_delay),
                |value| {
                    value
                        .parse()
                        .map(Duration::from_millis)
                        .map_err(|_| "Invalid OPENMUSIC_STAGE_DELAY_MS")
                },
            )?,
        };
        config.validate()?;
        Ok(config)
    }

    pub(crate) fn worker_url(&self) -> Result<Option<Url>, String> {
        let url = if self.engine == EngineKind::Yue2 && self.yue2_url.is_none() {
            Some(Url::parse("http://127.0.0.1:8790").map_err(|error| error.to_string())?)
        } else {
            self.yue2_url.clone()
        };
        if let Some(url) = &url {
            validate_worker_url(url, self.allow_remote_yue2)?;
        }
        Ok(url)
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if self.stage_delay > Duration::from_secs(5) {
            return Err("OPENMUSIC_STAGE_DELAY_MS must be within 0..=5000".into());
        }
        self.worker_url()?;
        Ok(())
    }
}

pub(crate) fn is_loopback(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        host == "localhost"
            || host.parse::<Ipv4Addr>().is_ok_and(|ip| ip.is_loopback())
            || host
                .trim_matches(['[', ']'])
                .parse::<Ipv6Addr>()
                .is_ok_and(|ip| ip.is_loopback())
    })
}

fn validate_worker_url(url: &Url, allow_remote: bool) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "YuE2 URL must use HTTP(S) and contain no credentials, query or fragment".into(),
        );
    }
    if !allow_remote && !is_loopback(url) {
        return Err("YuE2 URL must be loopback unless OPENMUSIC_ALLOW_REMOTE_YUE2=1".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_worker_urls_for_loopback_only_by_default() {
        for url in [
            "http://127.0.0.1:8790",
            "http://localhost:8790",
            "https://[::1]:8790",
        ] {
            assert!(validate_worker_url(&Url::parse(url).unwrap(), false).is_ok());
        }
        for url in [
            "file:///tmp/a",
            "http://user@localhost/",
            "http://localhost.example/",
            "http://169.254.169.254/",
            "http://localhost/?a=b",
        ] {
            assert!(validate_worker_url(&Url::parse(url).unwrap(), false).is_err());
        }
        assert!(validate_worker_url(&Url::parse("https://worker.example/").unwrap(), true).is_ok());
    }
}

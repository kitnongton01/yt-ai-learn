use std::env;
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub provider: String,
    pub gemini_api_key: String,
    pub gemini_model: String,
    pub openai_base_url: String,
    pub openai_api_key: String,
    pub openai_model: String,
    pub port: u16,
    pub notes_dir: PathBuf,
    pub cache_dir: PathBuf,
}

impl AppConfig {
    pub fn from_env() -> Self {
        let _ = dotenvy::dotenv();

        let provider = env::var("AI_PROVIDER").unwrap_or_else(|_| "gemini".to_string());
        let gemini_api_key = env::var("GEMINI_API_KEY").unwrap_or_default();
        let gemini_model =
            env::var("GEMINI_MODEL").unwrap_or_else(|_| "gemini-3.5-flash-lite".to_string());

        let openai_base_url = env::var("OPENAI_BASE_URL")
            .unwrap_or_else(|_| "http://localhost:11434/v1".to_string());
        let openai_api_key = env::var("OPENAI_API_KEY").unwrap_or_default();
        let openai_model = env::var("OPENAI_MODEL").unwrap_or_else(|_| "qwen2.5:7b".to_string());

        let port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(8787);

        let notes_dir =
            PathBuf::from(env::var("NOTES_DIR").unwrap_or_else(|_| "./notes".to_string()));
        let cache_dir =
            PathBuf::from(env::var("CACHE_DIR").unwrap_or_else(|_| "./cache".to_string()));

        Self {
            provider,
            gemini_api_key,
            gemini_model,
            openai_base_url,
            openai_api_key,
            openai_model,
            port,
            notes_dir,
            cache_dir,
        }
    }

    pub fn active_model(&self) -> &str {
        if self.provider == "openai_compat" {
            &self.openai_model
        } else {
            &self.gemini_model
        }
    }
}

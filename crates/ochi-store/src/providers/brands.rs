use serde_json::Value;
use url::Url;

pub fn known_provider_id<'a>(catalog_provider_id: &'a str, base_url: &str) -> Option<&'a str> {
    if !catalog_provider_id.is_empty() {
        return Some(catalog_provider_id);
    }
    let url = Url::parse(base_url).ok()?;
    Some(match url.host_str()? {
        "api.openai.com" => "openai",
        "api.deepseek.com" => "deepseek",
        "openrouter.ai" => "openrouter",
        "api.anthropic.com" => "anthropic",
        "generativelanguage.googleapis.com" => "google",
        "api.x.ai" => "xai",
        "api.moonshot.cn" | "api.moonshot.ai" => "moonshotai",
        "api.mistral.ai" => "mistral",
        "api.z.ai" => "zai",
        "api.siliconflow.cn" | "api.siliconflow.com" => "siliconflow",
        _ => return None,
    })
}

/// Vendor slugs with the model-name prefixes that identify them.
const VENDORS: &[(&str, &[&str])] = &[
    ("deepseek", &["deepseek"]),
    ("anthropic", &["claude"]),
    (
        "openai",
        &["gpt", "o1", "o3", "o4", "codex", "dall-e", "chatgpt-image"],
    ),
    ("google", &["gemini", "gemma"]),
    ("xai", &["grok"]),
    ("moonshotai", &["kimi", "moonshot"]),
    ("zai", &["glm"]),
    ("alibaba", &["qwen", "qwq"]),
    ("mistral", &["mistral", "codestral", "magistral"]),
    ("minimax", &["minimax"]),
];

pub fn model_vendor(id: &str) -> Option<&'static str> {
    let name = id.to_ascii_lowercase();
    let mut parts = name.rsplit('/');
    let leaf = parts.next().unwrap_or_default();
    let vendor = parts.find_map(|part| {
        VENDORS
            .iter()
            .find(|(vendor, _)| *vendor == part)
            .map(|(vendor, _)| *vendor)
    });
    vendor.or_else(|| {
        VENDORS.iter().find_map(|(vendor, prefixes)| {
            prefixes
                .iter()
                .any(|prefix| leaf.starts_with(prefix))
                .then_some(*vendor)
        })
    })
}

pub(super) fn provider_brand_icon(
    name: &str,
    catalog_provider_id: &str,
    base_url: &str,
) -> Option<&'static str> {
    known_provider_id(catalog_provider_id, base_url)
        .and_then(brand_icon)
        .or_else(|| {
            name.to_lowercase()
                .split_whitespace()
                .find_map(|word| brand_icon(word.trim_matches(['-', '_', '/', '(', ')'])))
        })
}

pub(super) fn model_brand_icon(catalog: &Value, remote_model: &str) -> Option<&'static str> {
    catalog["id"]
        .as_str()
        .and_then(model_vendor)
        .or_else(|| model_vendor(remote_model))
        .or_else(|| catalog["provider_id"].as_str())
        .and_then(brand_icon)
}

fn brand_icon(vendor: &str) -> Option<&'static str> {
    Some(match vendor {
        "openai" => "/brands/openai.svg",
        "anthropic" => "/brands/claude-color.svg",
        "google" => "/brands/gemini-color.svg",
        "deepseek" => "/brands/deepseek-color.svg",
        "xai" => "/brands/xai.svg",
        "moonshotai" => "/brands/kimi.svg",
        "zhipuai" | "zai" => "/brands/zhipu-color.svg",
        "alibaba" => "/brands/qwen-color.svg",
        "mistral" => "/brands/mistral-color.svg",
        "minimax" => "/brands/minimax-color.svg",
        "openrouter" => "/brands/openrouter.svg",
        "github-copilot" => "/brands/githubcopilot.svg",
        "siliconflow" => "/brands/siliconcloud-color.svg",
        _ => return None,
    })
}

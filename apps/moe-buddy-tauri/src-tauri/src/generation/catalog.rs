//! 生成预设目录：来自当前受信伙伴应用实际发布的非秘密配置投影。
//! 来源固定伙伴身份、选择代际与宿主配置代际，任何变更都推进目录修订，
//! 不比较端点/模型字符串，A→B→A 不复用旧授权。

use super::protocol::{PresetSummary, Purpose};
use moe_desktop_adapters::generation as transport;

/// 目录来源身份；组件值只单调变化，从不做字符串相等回退。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CatalogSource {
    pub(crate) owner: String,
    pub(crate) selection_generation: u64,
    pub(crate) host_generation: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct CatalogEntry {
    pub(crate) summary: PresetSummary,
    /// 校验解析后的 API 根；仅可生成预设持有，用于实际出站。
    pub(crate) endpoint_root: Option<String>,
}

#[derive(Clone, Debug)]
pub(crate) struct Catalog {
    pub(crate) source: CatalogSource,
    pub(crate) entries: Vec<CatalogEntry>,
    pub(crate) credential_available: bool,
}

/// 宿主已实现固定生成子集的协议；其他协议不得自动声明图片/视频支持。
const IMPLEMENTED_GENERATION_PROTOCOL: &str = "openai-compatible";

/// 逐用途解析：预设能否作为该用途的实际生成入口，Some 为解析出的 API 根。
/// 仅接受宿主实现了固定子集（images/generations 与 videos 派生）的协议，
/// 并经与传输一致的既有 PresetConfig 受信校验解析端点根。
fn resolve_purpose_root(preset: &moe_chat_app::PresetSnapshot, purpose: Purpose) -> Option<String> {
    if preset.provider != IMPLEMENTED_GENERATION_PROTOCOL {
        return None;
    }
    let root = transport::normalize_api_root(&preset.endpoint).ok()?;
    match purpose {
        // 两个用途当前从同一受信根派生；协议分化时在此按用途收窄。
        Purpose::Image | Purpose::Video => Some(root),
    }
}

/// 由受信快照构建目录投影；离线夹具明确不可生成。
pub(crate) fn project_catalog(
    source: CatalogSource,
    presets: &[moe_chat_app::PresetSnapshot],
    credential_available: bool,
) -> Catalog {
    let entries = presets
        .iter()
        .map(|preset| {
            let image_root = resolve_purpose_root(preset, Purpose::Image);
            let video_root = resolve_purpose_root(preset, Purpose::Video);
            let endpoint_root = image_root.clone().or(video_root.clone());
            let supported_purposes: Vec<Purpose> = image_root
                .is_some()
                .then_some(Purpose::Image)
                .into_iter()
                .chain(video_root.is_some().then_some(Purpose::Video))
                .collect();
            CatalogEntry {
                summary: PresetSummary {
                    id: preset.id.clone(),
                    label: preset.label.clone(),
                    protocol: preset.provider.clone(),
                    // 投影实际生成 API 根；不可生成预设保留原展示端点。
                    endpoint: endpoint_root
                        .clone()
                        .unwrap_or_else(|| preset.endpoint.clone()),
                    default_model: preset.model.clone(),
                    credential_available,
                    supported_purposes,
                },
                endpoint_root,
            }
        })
        .collect();
    Catalog {
        source,
        entries,
        credential_available,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(generation: u64) -> CatalogSource {
        CatalogSource {
            owner: "buddy-a".into(),
            selection_generation: 1,
            host_generation: generation,
        }
    }

    fn preset(id: &str, provider: &str, endpoint: &str) -> moe_chat_app::PresetSnapshot {
        moe_chat_app::PresetSnapshot {
            id: id.into(),
            label: id.into(),
            provider: provider.into(),
            model: "synthetic-model".into(),
            endpoint: endpoint.into(),
        }
    }

    #[test]
    fn offline_fixtures_never_project_generation_purposes() {
        let catalog = project_catalog(
            source(1),
            &[preset(
                "offline-echo",
                "offline-fixture",
                "https://offline.invalid/v1",
            )],
            false,
        );
        assert!(catalog.entries[0].summary.supported_purposes.is_empty());
        assert!(!catalog.entries[0].summary.credential_available);
        assert!(catalog.entries[0].endpoint_root.is_none());
    }

    #[test]
    fn configured_http_presets_support_both_purposes_with_resolved_roots() {
        let catalog = project_catalog(
            source(2),
            &[preset(
                "my-model",
                "openai-compatible",
                "http://127.0.0.1:9000/prefix//v1",
            )],
            true,
        );
        assert_eq!(
            catalog.entries[0].summary.supported_purposes,
            vec![Purpose::Image, Purpose::Video]
        );
        assert_eq!(
            catalog.entries[0].endpoint_root.as_deref(),
            Some("http://127.0.0.1:9000/prefix//v1")
        );
        assert!(catalog.entries[0].summary.credential_available);
    }

    #[test]
    fn unimplemented_protocols_do_not_project_generation_purposes() {
        // 逐用途解析只接受宿主实现固定子集的协议；端点可解析不等于支持。
        let catalog = project_catalog(
            source(3),
            &[preset(
                "custom-relay",
                "custom-relay",
                "http://127.0.0.1:9000/v1",
            )],
            true,
        );
        assert!(catalog.entries[0].summary.supported_purposes.is_empty());
        assert!(catalog.entries[0].endpoint_root.is_none());
        assert_eq!(
            catalog.entries[0].summary.endpoint,
            "http://127.0.0.1:9000/v1"
        );
    }

    #[test]
    fn sources_never_compare_equal_across_host_generations() {
        assert_ne!(source(1), source(2));
        assert_eq!(
            CatalogSource {
                owner: "buddy-a".into(),
                selection_generation: 3,
                host_generation: 7
            },
            CatalogSource {
                owner: "buddy-a".into(),
                selection_generation: 3,
                host_generation: 7
            }
        );
    }
}

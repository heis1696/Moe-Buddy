//! W2c 宿主内部工具来源门的能力句柄。
//! ToolCapability 只由 `WorkbenchState::authorize_tool_source` 签发，字段私有且
//! 不实现序列化，无法由 JSON/模型构造或转写；固定签发时的 document/project/
//! openGeneration 与单调 grant ID。撤权或打开代际变化经 ToolsCore 再验立即封闭
//! 后续服务与输出外传，不回滚已提交图。
//!
//! 首批冻结接口：拥有方（内置助手/MCP）在后续批次接线，当前仅受信测试调用，
//! 与 protocol.rs 的协议保留码同按 dead_code 保留。

use std::fmt;

use super::core::GenerationSnapshot;
use super::protocol::ToolOrigin;

/// 受信来源能力句柄；不 Clone，字段私有且不实现序列化。
#[allow(dead_code)]
pub(crate) struct ToolCapability {
    grant_id: u64,
    origin: ToolOrigin,
    document_revision: u64,
    project_id: String,
    open_generation: u64,
}

#[allow(dead_code)]
impl ToolCapability {
    /// 只在受信授权入口内构造；grant 已同时登记进 ToolsCore 授权表。
    pub(crate) fn grant(grant_id: u64, origin: ToolOrigin, snapshot: &GenerationSnapshot) -> Self {
        Self {
            grant_id,
            origin,
            document_revision: snapshot.document_revision,
            project_id: snapshot
                .context
                .as_ref()
                .map(|context| context.project_id.clone())
                .unwrap_or_default(),
            open_generation: snapshot.open_generation,
        }
    }

    /// ToolsCore 授权表内的匹配键；句柄本身不含可执行权限。
    pub(crate) fn grant_id(&self) -> u64 {
        self.grant_id
    }

    /// 句柄自带的绑定与当前受信快照比对；签名后换代/换项目/换 document
    /// 的旧句柄即使授权表异常也直接失效。
    pub(super) fn binds(&self, snapshot: &GenerationSnapshot) -> bool {
        self.document_revision == snapshot.document_revision
            && self.open_generation == snapshot.open_generation
            && snapshot
                .context
                .as_ref()
                .is_some_and(|context| context.project_id == self.project_id)
    }
}

impl fmt::Debug for ToolCapability {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        // 授权绑定细节不进入调试输出；grant/来源/代际足以定位问题。
        formatter
            .debug_struct("ToolCapability")
            .field("grant_id", &self.grant_id)
            .field("origin", &self.origin)
            .field("open_generation", &self.open_generation)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 句柄字段私有且不实现序列化：不存在 serde 支持，也无法在 crate 外构造。
    #[test]
    fn capability_is_opaque_and_grant_bound() {
        let mut generation = crate::generation::core::GenerationCore::new();
        generation.attach("session-1", 1).unwrap();
        let snapshot = GenerationSnapshot::of(&generation);
        let capability = ToolCapability::grant(7, ToolOrigin::Assistant, &snapshot);
        assert_eq!(capability.grant_id(), 7);
        // Debug 只输出 grant/来源/代际，不泄露项目身份。
        let rendered = format!("{capability:?}");
        assert!(!rendered.contains("wp-"));
    }
}

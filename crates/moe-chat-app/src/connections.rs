//! 应用级连接目录：名称、协议、服务地址与地址种类的受信目录。
//!
//! 本模块只维护目录规则（标识、配置校验、版本与引用检查），持久化和标识
//! 熵留在宿主适配。连接不拥有模型和参数，它们属于各伙伴的用途配置（见
//! [`crate::BuddyModelConfiguration`]）；凭据由宿主按连接另行保管，不进入目录。

use std::error::Error;
use std::fmt;

use moe_agent_runtime::{ConnectionConfig, EndpointKind, GatewayError};

use crate::MAX_SAFE_INTEGER;

/// 目录容量上限；超出明确拒绝，不静默淘汰。
pub const MAX_CONNECTIONS: usize = 64;
/// 连接标识的字节上限，与伙伴标识规则一致。
pub const MAX_CONNECTION_ID_BYTES: usize = 64;

/// 伙伴聊天用途在引用列表中的种类标识。
pub const BUDDY_CHAT_REFERENCE: &str = "buddy_chat";

/// 连接的稳定标识：首字符为 ASCII 字母或数字，其余只允许字母、数字、点、
/// 下划线或连字符；由受信宿主签发，前端不构造。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ConnectionId(String);

impl ConnectionId {
    pub fn new(value: impl Into<String>) -> Result<Self, ConnectionError> {
        let value = value.into();
        if value.is_empty()
            || value.len() > MAX_CONNECTION_ID_BYTES
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
            || !value.as_bytes()[0].is_ascii_alphanumeric()
            || value == "."
            || value == ".."
        {
            return Err(ConnectionError::InvalidId);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// 某处对连接的引用：`kind` 标明用途，`owner` 是引用它的受信对象。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionReference {
    pub kind: &'static str,
    pub owner_id: String,
    pub owner_label: String,
}

/// 连接的非秘密只读视图；不含凭据。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionSummary {
    pub id: String,
    pub version: u64,
    pub name: String,
    pub protocol: String,
    pub endpoint: String,
    pub endpoint_kind: EndpointKind,
}

/// 目录的只读快照；修订是 JavaScript 安全整数。
impl ConnectionSummary {
    /// 解析后的完整聊天请求路径；协议未适配或配置已不再合法时明确失败。
    pub fn chat_endpoint(&self) -> Result<String, GatewayError> {
        ConnectionConfig::new(
            self.name.clone(),
            self.protocol.clone(),
            self.endpoint.clone(),
            self.endpoint_kind,
        )?
        .chat_endpoint()
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionCatalogSnapshot {
    pub revision: u64,
    pub connections: Vec<ConnectionSummary>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ConnectionError {
    InvalidId,
    /// 恢复的目录状态自相矛盾（修订、版本序号或容量）。
    InvalidArchive,
    /// 目录修订已变化，调用方须按最新快照重试。
    StaleCatalog,
    /// 连接版本已变化（含删除后重建），不覆盖更新。
    StaleConnection,
    DuplicateId,
    NotFound,
    CapacityExceeded,
    RevisionExhausted,
    /// 连接仍被引用，删除未执行；携带全部引用位置。
    InUse(Vec<ConnectionReference>),
}

impl fmt::Display for ConnectionError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId => formatter.write_str("connection identifier is invalid"),
            Self::InvalidArchive => {
                formatter.write_str("connection catalog archive is inconsistent")
            }
            Self::StaleCatalog => formatter.write_str("connection catalog revision is stale"),
            Self::StaleConnection => formatter.write_str("connection version is stale"),
            Self::DuplicateId => formatter.write_str("connection identifier already exists"),
            Self::NotFound => formatter.write_str("connection was not found"),
            Self::CapacityExceeded => {
                formatter.write_str("connection catalog capacity is exhausted")
            }
            Self::RevisionExhausted => {
                formatter.write_str("connection catalog revision is exhausted")
            }
            Self::InUse(references) => write!(
                formatter,
                "connection is still referenced by {} usage(s)",
                references.len()
            ),
        }
    }
}

impl Error for ConnectionError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        None
    }
}

/// 目录条目：稳定标识、单调版本与非秘密配置。
#[derive(Clone, Debug, PartialEq)]
pub struct Connection {
    id: ConnectionId,
    version: u64,
    config: ConnectionConfig,
}

impl Connection {
    pub fn id(&self) -> &ConnectionId {
        &self.id
    }

    pub fn version(&self) -> u64 {
        self.version
    }

    pub fn config(&self) -> &ConnectionConfig {
        &self.config
    }

    pub fn summary(&self) -> ConnectionSummary {
        ConnectionSummary {
            id: self.id.as_str().to_owned(),
            version: self.version,
            name: self.config.display_name().to_owned(),
            protocol: self.config.protocol().to_owned(),
            endpoint: self.config.endpoint().to_owned(),
            endpoint_kind: self.config.endpoint_kind(),
        }
    }
}

/// 应用级连接目录。每次成功的增、改、删都推进目录修订；连接版本取自
/// 目录级单调计数，删除再建不能复用版本造成 ABA。
#[derive(Clone, Debug, PartialEq)]
pub struct ConnectionCatalog {
    revision: u64,
    next_version: u64,
    connections: Vec<Connection>,
}

impl ConnectionCatalog {
    pub fn empty() -> Self {
        Self {
            revision: 1,
            next_version: 1,
            connections: Vec::new(),
        }
    }

    /// 按持久化状态恢复；标识、版本与容量全部复验，失败不发布半份目录。
    pub fn restore(
        revision: u64,
        next_version: u64,
        connections: Vec<(ConnectionId, u64, ConnectionConfig)>,
    ) -> Result<Self, ConnectionError> {
        if !valid_revision(revision) || next_version == 0 || connections.len() > MAX_CONNECTIONS {
            return Err(ConnectionError::InvalidArchive);
        }
        let mut restored = Vec::with_capacity(connections.len());
        for (id, version, config) in connections {
            // 版本必须落在 JavaScript 安全整数内，否则宿主快照会被前端整份拒绝。
            if version == 0
                || version >= next_version
                || version > MAX_SAFE_INTEGER
                || next_version > MAX_SAFE_INTEGER
            {
                return Err(ConnectionError::InvalidArchive);
            }
            if restored
                .iter()
                .any(|connection: &Connection| connection.id == id)
            {
                return Err(ConnectionError::DuplicateId);
            }
            restored.push(Connection {
                id,
                version,
                config,
            });
        }
        Ok(Self {
            revision,
            next_version,
            connections: restored,
        })
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    /// 下一个将签发的连接版本；持久化时必须一并保存。
    pub fn next_version(&self) -> u64 {
        self.next_version
    }

    pub fn len(&self) -> usize {
        self.connections.len()
    }

    pub fn is_empty(&self) -> bool {
        self.connections.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<&Connection> {
        self.connections
            .iter()
            .find(|connection| connection.id.as_str() == id)
    }

    /// 复验调用方选中连接时看到的版本：连接缺失为 `NotFound`，版本不同
    /// （含删除后重建）为 `StaleConnection`。未被引用的连接改址不会推进任何
    /// 伙伴修订，所以引用连接的提交在落盘前必须经过这里，旧表单不能借改址
    /// 后的连接取得许可。
    pub fn check_version(
        &self,
        id: &str,
        expected_version: u64,
    ) -> Result<&Connection, ConnectionError> {
        let index = self.index(id)?;
        if self.connections[index].version != expected_version {
            return Err(ConnectionError::StaleConnection);
        }
        Ok(&self.connections[index])
    }

    pub fn connections(&self) -> &[Connection] {
        &self.connections
    }

    pub fn snapshot(&self) -> ConnectionCatalogSnapshot {
        ConnectionCatalogSnapshot {
            revision: self.revision,
            connections: self.connections.iter().map(Connection::summary).collect(),
        }
    }

    pub fn create(
        &mut self,
        expected_revision: u64,
        id: ConnectionId,
        config: ConnectionConfig,
    ) -> Result<ConnectionSummary, ConnectionError> {
        self.check_revision(expected_revision)?;
        if self.connections.len() >= MAX_CONNECTIONS {
            return Err(ConnectionError::CapacityExceeded);
        }
        if self.get(id.as_str()).is_some() {
            return Err(ConnectionError::DuplicateId);
        }
        let (version, next_version) = self.allocate_version()?;
        let connection = Connection {
            id,
            version,
            config,
        };
        let summary = connection.summary();
        self.connections.push(connection);
        self.next_version = next_version;
        self.advance_revision()?;
        Ok(summary)
    }

    pub fn update(
        &mut self,
        expected_revision: u64,
        id: &str,
        expected_version: u64,
        config: ConnectionConfig,
    ) -> Result<ConnectionSummary, ConnectionError> {
        self.check_revision(expected_revision)?;
        let index = self.index(id)?;
        if self.connections[index].version != expected_version {
            return Err(ConnectionError::StaleConnection);
        }
        let (version, next_version) = self.allocate_version()?;
        let connection = &mut self.connections[index];
        connection.version = version;
        connection.config = config;
        let summary = connection.summary();
        self.next_version = next_version;
        self.advance_revision()?;
        Ok(summary)
    }

    /// 删除连接。只要 `references` 非空就拒绝并原样返回全部引用位置，
    /// 不留下失效绑定；其余检查全部通过后才移除条目。
    pub fn delete(
        &mut self,
        expected_revision: u64,
        id: &str,
        expected_version: u64,
        references: Vec<ConnectionReference>,
    ) -> Result<ConnectionSummary, ConnectionError> {
        self.check_revision(expected_revision)?;
        let index = self.index(id)?;
        if self.connections[index].version != expected_version {
            return Err(ConnectionError::StaleConnection);
        }
        if !references.is_empty() {
            return Err(ConnectionError::InUse(references));
        }
        // 删除同样消耗版本序号：先确认序号空间未耗尽，再移除条目。
        let (_, next_version) = self.allocate_version()?;
        let removed = self.connections.remove(index);
        self.next_version = next_version;
        self.advance_revision()?;
        Ok(removed.summary())
    }

    fn index(&self, id: &str) -> Result<usize, ConnectionError> {
        self.connections
            .iter()
            .position(|connection| connection.id.as_str() == id)
            .ok_or(ConnectionError::NotFound)
    }

    fn check_revision(&self, expected_revision: u64) -> Result<(), ConnectionError> {
        if expected_revision == self.revision {
            Ok(())
        } else {
            Err(ConnectionError::StaleCatalog)
        }
    }

    fn allocate_version(&self) -> Result<(u64, u64), ConnectionError> {
        let version = self.next_version;
        let next_version = version
            .checked_add(1)
            .filter(|next| *next <= MAX_SAFE_INTEGER)
            .ok_or(ConnectionError::RevisionExhausted)?;
        Ok((version, next_version))
    }

    fn advance_revision(&mut self) -> Result<(), ConnectionError> {
        let next = self
            .revision
            .checked_add(1)
            .filter(|next| *next <= MAX_SAFE_INTEGER)
            .ok_or(ConnectionError::RevisionExhausted)?;
        self.revision = next;
        Ok(())
    }
}

fn valid_revision(revision: u64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&revision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use moe_agent_runtime::GatewayError;

    fn config(name: &str, endpoint: &str) -> ConnectionConfig {
        ConnectionConfig::new(
            name,
            "openai-compatible",
            endpoint,
            EndpointKind::ServiceRoot,
        )
        .unwrap()
    }

    fn id(value: &str) -> ConnectionId {
        ConnectionId::new(value).unwrap()
    }

    fn reference(owner: &str) -> ConnectionReference {
        ConnectionReference {
            kind: BUDDY_CHAT_REFERENCE,
            owner_id: owner.into(),
            owner_label: format!("{owner} label"),
        }
    }

    #[test]
    fn create_update_and_delete_advance_catalog_revision_and_versions() {
        let mut catalog = ConnectionCatalog::empty();
        assert_eq!(catalog.revision(), 1);
        let created = catalog
            .create(1, id("conn-a"), config("First", "https://api.example.com"))
            .unwrap();
        assert_eq!(created.version, 1);
        assert_eq!(catalog.revision(), 2);
        let updated = catalog
            .update(
                2,
                "conn-a",
                1,
                config("Renamed", "https://api.example.com/v1"),
            )
            .unwrap();
        assert_eq!(updated.version, 2);
        assert_eq!(updated.name, "Renamed");
        assert_eq!(catalog.revision(), 3);
        let deleted = catalog.delete(3, "conn-a", 2, Vec::new()).unwrap();
        assert_eq!(deleted.id, "conn-a");
        assert!(catalog.is_empty());
        assert_eq!(catalog.revision(), 4);
        assert_eq!(catalog.next_version(), 4);
    }

    #[test]
    fn stale_catalog_or_connection_versions_never_change_state() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(1, id("conn-a"), config("First", "https://api.example.com"))
            .unwrap();
        let before = catalog.clone();
        assert_eq!(
            catalog.create(1, id("conn-b"), config("Stale", "https://api.example.com")),
            Err(ConnectionError::StaleCatalog)
        );
        assert_eq!(
            catalog.update(1, "conn-a", 1, config("Stale", "https://api.example.com")),
            Err(ConnectionError::StaleCatalog)
        );
        assert_eq!(
            catalog.update(2, "conn-a", 2, config("Stale", "https://api.example.com")),
            Err(ConnectionError::StaleConnection)
        );
        assert_eq!(
            catalog.delete(2, "conn-a", 2, Vec::new()),
            Err(ConnectionError::StaleConnection)
        );
        assert_eq!(
            catalog.delete(2, "missing", 1, Vec::new()),
            Err(ConnectionError::NotFound)
        );
        assert_eq!(
            catalog.update(
                2,
                "missing",
                1,
                config("Missing", "https://api.example.com")
            ),
            Err(ConnectionError::NotFound)
        );
        assert_eq!(catalog, before);
    }

    #[test]
    fn duplicate_entries_are_rejected_and_invalid_configs_never_reach_the_catalog() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(1, id("conn-a"), config("First", "https://api.example.com"))
            .unwrap();
        let before = catalog.clone();
        assert_eq!(
            catalog.create(
                2,
                id("conn-a"),
                config("Duplicate", "https://api.example.com")
            ),
            Err(ConnectionError::DuplicateId)
        );
        assert_eq!(catalog, before);
        // 配置在构造时即校验：不安全地址、重复追加的根地址和未适配协议之外的
        // 非法输入都拿不到 ConnectionConfig，也就进不了目录。
        assert_eq!(
            ConnectionConfig::new(
                "Plain http",
                "openai-compatible",
                "http://example.com",
                EndpointKind::Complete
            )
            .err(),
            Some(GatewayError::InvalidInput("invalid endpoint"))
        );
        assert!(
            ConnectionConfig::new(
                "Double append",
                "openai-compatible",
                "https://api.example.com/chat/completions",
                EndpointKind::ServiceRoot
            )
            .is_err()
        );
        assert!(
            ConnectionConfig::new(
                "",
                "openai-compatible",
                "https://api.example.com",
                EndpointKind::ServiceRoot
            )
            .is_err()
        );
    }

    #[test]
    fn delete_lists_every_reference_and_leaves_the_connection_in_place() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(1, id("shared"), config("Shared", "https://api.example.com"))
            .unwrap();
        let references = vec![reference("buddy-a"), reference("buddy-b")];
        let error = catalog
            .delete(2, "shared", 1, references.clone())
            .unwrap_err();
        assert_eq!(error, ConnectionError::InUse(references));
        assert_eq!(catalog.get("shared").unwrap().version(), 1);
        assert_eq!(catalog.revision(), 2);
        catalog.delete(2, "shared", 1, Vec::new()).unwrap();
    }

    #[test]
    fn delete_and_recreate_never_reuses_a_version() {
        let mut catalog = ConnectionCatalog::empty();
        let first = catalog
            .create(1, id("stable-id"), config("Old", "https://api.example.com"))
            .unwrap()
            .version;
        catalog.delete(2, "stable-id", first, Vec::new()).unwrap();
        let second = catalog
            .create(3, id("stable-id"), config("New", "https://api.example.com"))
            .unwrap()
            .version;
        assert!(second > first);
        assert_eq!(
            catalog.update(
                4,
                "stable-id",
                first,
                config("Stale", "https://api.example.com")
            ),
            Err(ConnectionError::StaleConnection)
        );
    }

    #[test]
    fn checked_versions_match_the_selected_connection_or_report_stale_and_missing() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(1, id("conn-a"), config("First", "https://api.example.com"))
            .unwrap();
        // 未被引用的连接改址只推进连接版本：按旧版本提交的引用必须在这里被挡住。
        catalog
            .update(
                catalog.revision(),
                "conn-a",
                1,
                config("Moved", "https://api.example.com/v1"),
            )
            .unwrap();
        let current = catalog.check_version("conn-a", 2).unwrap();
        assert_eq!(current.config().endpoint(), "https://api.example.com/v1");
        assert_eq!(
            catalog.check_version("conn-a", 1).err(),
            Some(ConnectionError::StaleConnection)
        );
        // 为 0 或超前的版本同样视为过期，不会被当成“任意版本”放行。
        for version in [0, 3, MAX_SAFE_INTEGER] {
            assert_eq!(
                catalog.check_version("conn-a", version).err(),
                Some(ConnectionError::StaleConnection),
                "{version}"
            );
        }
        // 缺失的连接按不存在报告，不透露任何版本信息。
        assert_eq!(
            catalog.check_version("conn-missing", 2).err(),
            Some(ConnectionError::NotFound)
        );
        catalog
            .delete(catalog.revision(), "conn-a", 2, Vec::new())
            .unwrap();
        assert_eq!(
            catalog.check_version("conn-a", 2).err(),
            Some(ConnectionError::NotFound)
        );
    }

    #[test]
    fn capacity_and_exhausted_revisions_fail_without_partial_updates() {
        let mut catalog = ConnectionCatalog::empty();
        for index in 0..MAX_CONNECTIONS {
            let id = ConnectionId::new(format!("conn-{index}")).unwrap();
            catalog
                .create(
                    catalog.revision(),
                    id,
                    config("Fill", "https://api.example.com"),
                )
                .unwrap();
        }
        let revision = catalog.revision();
        assert_eq!(
            catalog.create(
                revision,
                id("overflow"),
                config("Overflow", "https://api.example.com")
            ),
            Err(ConnectionError::CapacityExceeded)
        );
        assert_eq!(catalog.len(), MAX_CONNECTIONS);
        assert_eq!(catalog.revision(), revision);

        catalog.revision = MAX_SAFE_INTEGER;
        catalog.next_version = MAX_SAFE_INTEGER;
        let target = catalog.connections()[0].summary();
        assert_eq!(
            catalog.update(
                MAX_SAFE_INTEGER,
                &target.id,
                target.version,
                config("Full", "https://api.example.com")
            ),
            Err(ConnectionError::RevisionExhausted)
        );
        assert_eq!(
            catalog.delete(MAX_SAFE_INTEGER, &target.id, target.version, Vec::new()),
            Err(ConnectionError::RevisionExhausted)
        );
        assert_eq!(catalog.revision(), MAX_SAFE_INTEGER);
        assert_eq!(catalog.next_version(), MAX_SAFE_INTEGER);
    }

    #[test]
    fn restore_revalidates_identifiers_versions_and_duplicates() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(1, id("conn-a"), config("First", "https://api.example.com"))
            .unwrap();
        let snapshot = catalog.snapshot();
        let restored = ConnectionCatalog::restore(
            catalog.revision(),
            catalog.next_version(),
            vec![(id("conn-a"), 1, config("First", "https://api.example.com"))],
        )
        .unwrap();
        assert_eq!(restored, catalog);
        assert_eq!(restored.snapshot(), snapshot);
        assert!(ConnectionCatalog::restore(0, 1, Vec::new()).is_err());
        assert!(ConnectionCatalog::restore(1, 0, Vec::new()).is_err());
        assert!(
            ConnectionCatalog::restore(
                1,
                1,
                vec![(id("conn-a"), 1, config("X", "https://api.example.com"))]
            )
            .is_err()
        );
        assert!(
            ConnectionCatalog::restore(
                1,
                2,
                vec![
                    (id("conn-a"), 1, config("X", "https://api.example.com")),
                    (id("conn-a"), 1, config("Y", "https://api.example.com")),
                ]
            )
            .is_err()
        );
    }

    #[test]
    fn restored_versions_stay_in_the_javascript_safe_range_and_summaries_resolve() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(1, id("conn-a"), config("Root", "https://api.example.com"))
            .unwrap();
        let summary = catalog.connections()[0].summary();
        assert_eq!(
            summary.chat_endpoint().unwrap(),
            "https://api.example.com/chat/completions"
        );
        let mut unadapted = summary.clone();
        unadapted.protocol = String::from("custom-relay");
        assert_eq!(
            unadapted.chat_endpoint(),
            Err(GatewayError::UnsupportedCapability)
        );
        let entry = |version: u64| {
            vec![(
                id("conn-a"),
                version,
                config("Root", "https://api.example.com"),
            )]
        };
        // 版本或下一个版本号超出 JavaScript 安全整数：档案自相矛盾，恢复拒绝。
        assert!(ConnectionCatalog::restore(2, MAX_SAFE_INTEGER + 1, entry(1)).is_err());
        assert!(ConnectionCatalog::restore(2, MAX_SAFE_INTEGER, entry(MAX_SAFE_INTEGER)).is_err());
        assert!(
            ConnectionCatalog::restore(2, MAX_SAFE_INTEGER, entry(MAX_SAFE_INTEGER - 1)).is_ok()
        );
        assert!(ConnectionCatalog::restore(MAX_SAFE_INTEGER + 1, 1, Vec::new()).is_err());
    }

    #[test]
    fn identifiers_follow_the_buddy_id_rules() {
        for value in ["c", "conn-0123abcdef", "A.b_C-9", &"x".repeat(64)] {
            assert_eq!(ConnectionId::new(value).unwrap().as_str(), value);
        }
        for value in [
            "",
            ".c",
            "-c",
            "_c",
            ". ",
            "c d",
            "c/d",
            "c\\d",
            ".",
            "..",
            "é",
            &"x".repeat(65),
        ] {
            assert_eq!(
                ConnectionId::new(value).err(),
                Some(ConnectionError::InvalidId),
                "{value:?}"
            );
        }
    }
}

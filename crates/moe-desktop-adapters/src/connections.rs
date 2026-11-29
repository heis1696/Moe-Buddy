//! 应用级连接目录的本机文件适配。目录与伙伴档案同属一个存档根、共用同一把
//! 排他锁（由调用方持有）；单帧 JSON，经 pending 文件同步后改名发布。
//! 只保存非秘密配置，任何凭据都不进入文件。
use moe_agent_runtime::ConnectionConfig;
use moe_chat_app::{
    BuddyId, BuddyRegistry, BuddyRegistrySnapshot, ChatUsageSettings, ConnectionCatalog,
    ConnectionId,
};
use serde_json::json;

use super::{
    BuddyCommitReceipt, BuddyPublicationState, BuddyRegistryCommitReceipt, BuddyRegistryIoStage,
    BuddyStorage, BuddyStorageError, exact_keys, json_field, not_published, read_bounded_frame,
    sync_registry_directory,
};

pub(crate) const CONNECTIONS_FILE: &str = "connections.v1";
pub(crate) const CONNECTIONS_PENDING: &str = "connections.pending";
const MAX_CONNECTION_CATALOG_BYTES: u64 = 262_144;

/// 读取连接目录并复验档案引用。文件缺失按空目录处理；此时任何伙伴对连接
/// 的引用都构成失效绑定，拒绝打开并保留现场。
pub(crate) fn load_connection_catalog(
    root: &std::path::Path,
    registry: &BuddyRegistry,
) -> Result<ConnectionCatalog, BuddyStorageError> {
    let path = root.join(CONNECTIONS_FILE);
    let catalog = if root
        .join(CONNECTIONS_PENDING)
        .try_exists()
        .map_err(|error| BuddyStorageError::io(BuddyRegistryIoStage::Read, error))?
    {
        return Err(BuddyStorageError::PendingConnections);
    } else if path
        .try_exists()
        .map_err(|error| BuddyStorageError::io(BuddyRegistryIoStage::Read, error))?
    {
        decode_connection_catalog(&read_bounded_frame(&path, MAX_CONNECTION_CATALOG_BYTES)?)?
    } else {
        ConnectionCatalog::empty()
    };
    for profile in registry.buddies() {
        if let Some(id) = profile.model().and_then(|model| model.connection_id())
            && catalog.get(id.as_str()).is_none()
        {
            return Err(BuddyStorageError::ConnectionMissing);
        }
    }
    Ok(catalog)
}

pub(crate) fn encode_connection_catalog(
    catalog: &ConnectionCatalog,
) -> Result<Vec<u8>, BuddyStorageError> {
    let connections = catalog
        .connections()
        .iter()
        .map(|connection| {
            let config = connection.config();
            json!({
                "id": connection.id().as_str(),
                "version": connection.version(),
                "name": config.display_name(),
                "protocol": config.protocol(),
                "endpoint": config.endpoint(),
                "endpointKind": config.endpoint_kind().as_str(),
            })
        })
        .collect::<Vec<_>>();
    let bytes = serde_json::to_vec(&json!({
        "version": 1,
        "revision": catalog.revision(),
        "nextVersion": catalog.next_version(),
        "connections": connections,
    }))
    .map_err(|_| BuddyStorageError::InvalidArchive)?;
    if bytes.len() as u64 > MAX_CONNECTION_CATALOG_BYTES {
        return Err(BuddyStorageError::Catalog(
            moe_chat_app::ConnectionError::CapacityExceeded,
        ));
    }
    Ok(bytes)
}

pub(crate) fn decode_connection_catalog(
    bytes: &[u8],
) -> Result<ConnectionCatalog, BuddyStorageError> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| BuddyStorageError::InvalidArchive)?;
    if !exact_keys(
        &value,
        &["version", "revision", "nextVersion", "connections"],
    ) || value.get("version").and_then(serde_json::Value::as_u64) != Some(1)
    {
        return Err(BuddyStorageError::InvalidArchive);
    }
    let number = |key: &str| {
        json_field(&value, key)?
            .as_u64()
            .ok_or(BuddyStorageError::InvalidArchive)
    };
    let entries = json_field(&value, "connections")?
        .as_array()
        .ok_or(BuddyStorageError::InvalidArchive)?;
    let mut connections = Vec::with_capacity(entries.len());
    for entry in entries {
        if !exact_keys(
            entry,
            &[
                "id",
                "version",
                "name",
                "protocol",
                "endpoint",
                "endpointKind",
            ],
        ) {
            return Err(BuddyStorageError::InvalidArchive);
        }
        let string = |key: &str| {
            json_field(entry, key)?
                .as_str()
                .ok_or(BuddyStorageError::InvalidArchive)
        };
        let id = ConnectionId::new(string("id")?).map_err(BuddyStorageError::Catalog)?;
        let version = json_field(entry, "version")?
            .as_u64()
            .ok_or(BuddyStorageError::InvalidArchive)?;
        let endpoint_kind = moe_agent_runtime::EndpointKind::parse(string("endpointKind")?)
            .ok_or(BuddyStorageError::InvalidArchive)?;
        let config = ConnectionConfig::new(
            string("name")?,
            string("protocol")?,
            string("endpoint")?,
            endpoint_kind,
        )
        .map_err(BuddyStorageError::ConnectionConfiguration)?;
        connections.push((id, version, config));
    }
    ConnectionCatalog::restore(number("revision")?, number("nextVersion")?, connections)
        .map_err(BuddyStorageError::Catalog)
}

#[cfg(not(test))]
pub(crate) fn write_connection_catalog(
    root: &std::path::Path,
    catalog: &ConnectionCatalog,
) -> Result<BuddyRegistryCommitReceipt, BuddyStorageError> {
    write_connection_catalog_with_fault(root, catalog, None)
}

pub(crate) fn write_connection_catalog_with_fault(
    root: &std::path::Path,
    catalog: &ConnectionCatalog,
    fault: Option<BuddyRegistryIoStage>,
) -> Result<BuddyRegistryCommitReceipt, BuddyStorageError> {
    use std::io::Write;
    let pending = root.join(CONNECTIONS_PENDING);
    let bytes = encode_connection_catalog(catalog)?;
    if fault == Some(BuddyRegistryIoStage::CreateConnectionsPending) {
        return Err(BuddyStorageError::io(
            BuddyRegistryIoStage::CreateConnectionsPending,
            std::io::Error::other("synthetic create-connections-pending failure"),
        ));
    }
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&pending)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                BuddyStorageError::PendingConnections
            } else {
                BuddyStorageError::io(BuddyRegistryIoStage::CreateConnectionsPending, error)
            }
        })?;
    if fault == Some(BuddyRegistryIoStage::WriteConnectionsPending) {
        return Err(BuddyStorageError::io(
            BuddyRegistryIoStage::WriteConnectionsPending,
            std::io::Error::other("synthetic write-connections-pending failure"),
        ));
    }
    file.write_all(&bytes).map_err(|error| {
        BuddyStorageError::io(BuddyRegistryIoStage::WriteConnectionsPending, error)
    })?;
    if fault == Some(BuddyRegistryIoStage::SyncConnectionsPending) {
        return Err(BuddyStorageError::io(
            BuddyRegistryIoStage::SyncConnectionsPending,
            std::io::Error::other("synthetic sync-connections-pending failure"),
        ));
    }
    file.sync_all().map_err(|error| {
        BuddyStorageError::io(BuddyRegistryIoStage::SyncConnectionsPending, error)
    })?;
    drop(file);
    if fault == Some(BuddyRegistryIoStage::PublishConnections) {
        return Err(BuddyStorageError::io(
            BuddyRegistryIoStage::PublishConnections,
            std::io::Error::other("synthetic publish-connections failure"),
        ));
    }
    std::fs::rename(pending, root.join(CONNECTIONS_FILE))
        .map_err(|error| BuddyStorageError::io(BuddyRegistryIoStage::PublishConnections, error))
        .and_then(|()| {
            if fault == Some(BuddyRegistryIoStage::SyncConnectionsDirectory) {
                return Err(BuddyStorageError::io(
                    BuddyRegistryIoStage::SyncConnectionsDirectory,
                    std::io::Error::other("synthetic connections-directory-sync failure"),
                ));
            }
            sync_registry_directory(root)
                .map(|directory_synced| BuddyRegistryCommitReceipt {
                    revision: catalog.revision(),
                    file_synced: true,
                    directory_synced,
                })
                .map_err(|error| {
                    BuddyStorageError::io(BuddyRegistryIoStage::SyncConnectionsDirectory, error)
                })
        })
}

/// 连接目录提交回执。`publication` 是连接目录文件的发布结果；只有连带推进了
/// 引用伙伴的档案版本时才有 `registry_publication`。两者都不是执行票据。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConnectionCommit {
    pub registry: BuddyRegistrySnapshot,
    pub catalog: moe_chat_app::ConnectionCatalogSnapshot,
    pub publication: BuddyRegistryCommitReceipt,
    pub registry_publication: Option<BuddyRegistryCommitReceipt>,
    /// 因本次提交重新绑定的伙伴。
    pub affected_buddies: Vec<String>,
    /// 请求地址或协议是否变化；为真时引用伙伴的发送许可已被收回。
    pub destination_changed: bool,
    pub connection: moe_chat_app::ConnectionSummary,
}

/// 伙伴用途提交回执：档案发布回执加解析后的用途配置（非秘密）。
#[derive(Clone, Debug, PartialEq)]
pub struct ChatUsageCommit {
    pub receipt: BuddyCommitReceipt,
    pub usage: ChatUsageSettings,
}

/// 用途绑定发起时的乐观并发栅栏。伙伴修订拦不住未被引用的连接改址，所以除
/// 修订之外还必须携带用户选中连接时看到的连接版本，两者在提交前一起复验。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UsageBindingFence {
    /// 发起时的伙伴注册表修订。
    pub expected_buddies_revision: u64,
    /// 用户选中连接时看到的连接版本。
    pub expected_connection_version: u64,
}

/// 一处待应用的用途绑定：伙伴、解析后的配置及其已发布的档案版本。
type PendingBinding = (String, ChatUsageSettings, u64, u64);

impl BuddyStorage {
    /// 目录的只读非秘密快照。
    pub fn connection_catalog(
        &self,
    ) -> Result<moe_chat_app::ConnectionCatalogSnapshot, BuddyStorageError> {
        self.ensure_registry_known()?;
        Ok(self.catalog.snapshot())
    }

    /// 引用指定连接的全部伙伴聊天用途。
    pub fn connection_references(
        &self,
        connection_id: &str,
    ) -> Result<Vec<moe_chat_app::ConnectionReference>, BuddyStorageError> {
        self.ensure_registry_known()?;
        Ok(self.registry.connection_references(connection_id))
    }

    /// 伙伴的非秘密聊天用途配置：地址已按连接解析，许可固定为未授予；
    /// 未配置模型时为 `None`。
    pub fn chat_usage_settings(
        &self,
        buddy_id: &str,
    ) -> Result<Option<ChatUsageSettings>, BuddyStorageError> {
        self.ensure_registry_known()?;
        let id = BuddyId::new(buddy_id).map_err(BuddyStorageError::Registry)?;
        self.usage_settings(&id)
    }

    fn usage_settings(&self, id: &BuddyId) -> Result<Option<ChatUsageSettings>, BuddyStorageError> {
        let profile = self
            .registry
            .profile(id)
            .ok_or(BuddyStorageError::BuddyNotFound)?;
        profile
            .model()
            .map(|model| {
                model
                    .resolve(&self.catalog, profile.persona(), false)
                    .map_err(BuddyStorageError::Usage)
            })
            .transpose()
    }

    /// 新建连接并签发标识；标识熵来自系统随机源，不由调用方提供。
    pub fn create_connection(
        &mut self,
        expected_connections_revision: u64,
        config: ConnectionConfig,
    ) -> Result<ConnectionCommit, BuddyStorageError> {
        self.ensure_registry_known()?;
        let mut seed = [0u8; 16];
        getrandom::fill(&mut seed).map_err(|error| {
            BuddyStorageError::io(
                BuddyRegistryIoStage::GenerateId,
                std::io::Error::other(error),
            )
        })?;
        let id = ConnectionId::new(format!("conn-{:032x}", u128::from_le_bytes(seed)))
            .map_err(BuddyStorageError::Catalog)?;
        let mut candidate = self.catalog.clone();
        let connection = candidate
            .create(expected_connections_revision, id, config)
            .map_err(|error| not_published(BuddyStorageError::Catalog(error)))?;
        let publication = self.publish_catalog(candidate)?;
        Ok(ConnectionCommit {
            registry: self.registry.snapshot(),
            catalog: self.catalog.snapshot(),
            publication,
            registry_publication: None,
            affected_buddies: Vec::new(),
            destination_changed: false,
            connection,
        })
    }

    /// 编辑连接。引用它的伙伴随之推进模型配置版本，已在内存的实例按新地址
    /// 重新绑定；请求地址或协议变化、或调用方以 `revoke_consent` 声明连接的
    /// 凭据已被清除时，这些伙伴的发送许可被收回。有引用伙伴存在在途请求、
    /// 或任一引用用途无法按新配置解析出合法聊天地址时，整次编辑不执行。
    pub fn update_connection(
        &mut self,
        expected_connections_revision: u64,
        expected_buddies_revision: u64,
        connection_id: &str,
        expected_version: u64,
        config: ConnectionConfig,
        revoke_consent: bool,
    ) -> Result<ConnectionCommit, BuddyStorageError> {
        self.ensure_registry_known()?;
        let previous = self.catalog.get(connection_id).ok_or_else(|| {
            not_published(BuddyStorageError::Catalog(
                moe_chat_app::ConnectionError::NotFound,
            ))
        })?;
        let destination_changed = previous.config().protocol() != config.protocol()
            || previous.config().endpoint() != config.endpoint()
            || previous.config().endpoint_kind() != config.endpoint_kind();
        let mut candidate_catalog = self.catalog.clone();
        let connection = candidate_catalog
            .update(
                expected_connections_revision,
                connection_id,
                expected_version,
                config,
            )
            .map_err(|error| not_published(BuddyStorageError::Catalog(error)))?;
        let mut candidate_registry = self.registry.clone();
        candidate_registry
            .touch_connection_usages(expected_buddies_revision, connection_id)
            .map_err(|error| not_published(BuddyStorageError::Registry(error)))?;
        let bindings = self.plan_bindings(
            &candidate_registry,
            &candidate_catalog,
            connection_id,
            destination_changed || revoke_consent,
        )?;
        // 先发布连接目录，再发布伙伴档案：已发布的档案永不引用未发布的连接。
        let publication = match self.publish_catalog(candidate_catalog) {
            Ok(publication) => publication,
            Err(error) => {
                // 目录已发布而后续步骤未完成时，引用伙伴的实例不能继续沿用旧地址。
                if error.publication_state() == Some(BuddyPublicationState::Published) {
                    self.quarantine(&bindings);
                }
                return Err(error);
            }
        };
        let registry_publication = if candidate_registry.revision() != self.registry.revision() {
            match self.publish_candidate(candidate_registry) {
                Ok(receipt) => Some(receipt),
                Err(error) => {
                    // 目录已发布；档案未完成发布时，引用伙伴的实例不能继续沿用旧地址。
                    self.quarantine(&bindings);
                    return Err(BuddyStorageError::CatalogCommit {
                        disposition: BuddyPublicationState::Published,
                        source: Box::new(error),
                    });
                }
            }
        } else {
            None
        };
        let mut failure = None;
        for (buddy_id, resolved, model_revision, persona_revision) in &bindings {
            let Some(app) = self.apps.get_mut(buddy_id) else {
                continue;
            };
            // 档案已经发布：每个应用失败的实例都要封闭，不能沿用旧配置；只保留首个错误。
            if let Err(error) =
                app.configure_usage_binding(resolved, *model_revision, *persona_revision)
            {
                app.mark_buddy_configuration_unknown();
                failure = failure.or(Some(error));
            }
        }
        if let Some(error) = failure {
            return Err(BuddyStorageError::RegistryCommit {
                disposition: BuddyPublicationState::Published,
                source: Box::new(BuddyStorageError::Application(error)),
            });
        }
        Ok(ConnectionCommit {
            registry: self.registry.snapshot(),
            catalog: self.catalog.snapshot(),
            publication,
            registry_publication,
            affected_buddies: bindings
                .iter()
                .map(|(buddy_id, ..)| buddy_id.clone())
                .collect(),
            destination_changed,
            connection,
        })
    }

    /// 为引用该连接的每个伙伴解析新配置；每个用途都要能合成合法预设（包括
    /// 尚未加载的实例），已在内存的实例另做无副作用预检。
    fn plan_bindings(
        &self,
        registry: &BuddyRegistry,
        catalog: &ConnectionCatalog,
        connection_id: &str,
        revoke_consent: bool,
    ) -> Result<Vec<PendingBinding>, BuddyStorageError> {
        let mut bindings = Vec::new();
        for profile in registry.buddies() {
            let Some(model) = profile.model() else {
                continue;
            };
            if !model
                .connection_id()
                .is_some_and(|id| id.as_str() == connection_id)
            {
                continue;
            }
            let allow_transmission = !revoke_consent
                && self
                    .apps
                    .get(profile.id().as_str())
                    .is_some_and(|app| app.snapshot().external_transmission_allowed);
            let resolved = model
                .resolve(catalog, profile.persona(), allow_transmission)
                .map_err(|error| not_published(BuddyStorageError::Usage(error)))?;
            resolved
                .validate()
                .map_err(|error| not_published(BuddyStorageError::ModelConfiguration(error)))?;
            let model_revision = profile.model_revision();
            let persona_revision = profile.persona_revision();
            if let Some(app) = self.apps.get(profile.id().as_str()) {
                app.preflight_usage_binding(&resolved, model_revision, persona_revision)
                    .map_err(|error| not_published(BuddyStorageError::Application(error)))?;
            }
            bindings.push((
                profile.id().as_str().to_owned(),
                resolved,
                model_revision,
                persona_revision,
            ));
        }
        Ok(bindings)
    }

    /// 删除连接。只要仍有伙伴引用就拒绝并列出全部引用位置，不留下失效绑定。
    pub fn delete_connection(
        &mut self,
        expected_connections_revision: u64,
        connection_id: &str,
        expected_version: u64,
    ) -> Result<ConnectionCommit, BuddyStorageError> {
        self.ensure_registry_known()?;
        let references = self.registry.connection_references(connection_id);
        let mut candidate = self.catalog.clone();
        let connection = candidate
            .delete(
                expected_connections_revision,
                connection_id,
                expected_version,
                references,
            )
            .map_err(|error| not_published(BuddyStorageError::Catalog(error)))?;
        let publication = self.publish_catalog(candidate)?;
        Ok(ConnectionCommit {
            registry: self.registry.snapshot(),
            catalog: self.catalog.snapshot(),
            publication,
            registry_publication: None,
            affected_buddies: Vec::new(),
            destination_changed: false,
            connection,
        })
    }

    /// 把伙伴的聊天用途绑定到连接并立即应用到它的实例：连接给出地址，用途
    /// 独立保存模型与参数；只接受连接用途，历史内联配置经
    /// `commit_configuration_with_runtime` 提交。`fence` 是发起时的两道版本
    /// 栅栏，提交前先行复验：伙伴修订之外还必须对上用户选中连接时看到的
    /// 连接版本，连接缺失或版本已变化都不执行，原绑定与许可保持不变。未被
    /// 引用的连接改址不推进伙伴修订，连接版本这道复验是旧表单与当前目录之间
    /// 唯一的区别。发送许可只在本次进程有效，由调用方显式授予。
    pub fn bind_chat_usage(
        &mut self,
        buddy_id: &str,
        fence: UsageBindingFence,
        usage: moe_chat_app::BuddyModelConfiguration,
        persona: &str,
        allow_transmission: bool,
        now: u64,
    ) -> Result<ChatUsageCommit, BuddyStorageError> {
        self.ensure_registry_known()?;
        if self.active_buddy_id != buddy_id {
            return Err(not_published(BuddyStorageError::InactiveBuddy));
        }
        let connection_id = usage.connection_id().ok_or_else(|| {
            not_published(BuddyStorageError::Registry(
                moe_chat_app::BuddyError::InvalidConfiguration,
            ))
        })?;
        self.catalog
            .check_version(connection_id.as_str(), fence.expected_connection_version)
            .map_err(|error| not_published(BuddyStorageError::Catalog(error)))?;
        let id = BuddyId::new(buddy_id).map_err(BuddyStorageError::Registry)?;
        let mut candidate = self.registry.clone();
        let profile_revision = candidate
            .profile(&id)
            .ok_or(BuddyStorageError::BuddyNotFound)?
            .profile_revision();
        candidate
            .commit_configuration(
                fence.expected_buddies_revision,
                &id,
                profile_revision,
                persona,
                usage,
            )
            .map_err(|error| not_published(BuddyStorageError::Registry(error)))?;
        let (receipt, usage) = self.commit_usage(
            buddy_id,
            fence.expected_buddies_revision,
            candidate,
            allow_transmission,
            now,
        )?;
        Ok(ChatUsageCommit { receipt, usage })
    }

    /// 解析已提交候选中的用途、发布档案并应用到该伙伴的实例。发布结果与内存
    /// 应用结果分别出具回执：已发布但实例未能对齐时封闭该实例，不回写旧配置。
    pub(super) fn commit_usage(
        &mut self,
        buddy_id: &str,
        expected_buddies_revision: u64,
        candidate: BuddyRegistry,
        allow_transmission: bool,
        now: u64,
    ) -> Result<(BuddyCommitReceipt, ChatUsageSettings), BuddyStorageError> {
        let next = candidate
            .profile(&BuddyId::new(buddy_id).map_err(BuddyStorageError::Registry)?)
            .ok_or(BuddyStorageError::BuddyNotFound)?;
        let model_revision = next.model_revision();
        let persona_revision = next.persona_revision();
        let resolved = next
            .model()
            .ok_or(BuddyStorageError::Registry(
                moe_chat_app::BuddyError::InvalidConfiguration,
            ))?
            .resolve(&self.catalog, next.persona(), allow_transmission)
            .map_err(|error| not_published(BuddyStorageError::Usage(error)))?;
        self.prepare_buddy(buddy_id, expected_buddies_revision, now)
            .map_err(not_published)?;
        self.apps
            .get(buddy_id)
            .ok_or(BuddyStorageError::BuddyNotFound)?
            .preflight_usage_binding(&resolved, model_revision, persona_revision)
            .map_err(|error| not_published(BuddyStorageError::Application(error)))?;
        let publication = match self.publish_candidate(candidate) {
            Ok(publication) => publication,
            Err(error) => {
                if error.publication_state() == Some(BuddyPublicationState::Published) {
                    self.apps
                        .get_mut(buddy_id)
                        .expect("prepared application remains cached")
                        .mark_buddy_configuration_unknown();
                }
                return Err(error);
            }
        };
        let result = self
            .apps
            .get_mut(buddy_id)
            .expect("prepared application remains cached")
            .configure_usage_binding(&resolved, model_revision, persona_revision);
        if let Err(error) = result {
            self.apps
                .get_mut(buddy_id)
                .expect("prepared application remains cached")
                .mark_buddy_configuration_unknown();
            return Err(BuddyStorageError::RegistryCommit {
                disposition: BuddyPublicationState::Published,
                source: Box::new(BuddyStorageError::Application(error)),
            });
        }
        Ok((
            BuddyCommitReceipt {
                registry: self.registry.snapshot(),
                publication,
                candidate: None,
            },
            resolved,
        ))
    }

    /// Published 封闭路径：目录或档案已发布而实例未能对齐时，隔离受影响实例。
    fn quarantine(&mut self, bindings: &[PendingBinding]) {
        for (buddy_id, ..) in bindings {
            if let Some(app) = self.apps.get_mut(buddy_id) {
                app.mark_buddy_configuration_unknown();
            }
        }
    }

    /// 先发布连接目录；失败按准确发布状态报告，Unknown 冻结后续业务。
    fn publish_catalog(
        &mut self,
        candidate: ConnectionCatalog,
    ) -> Result<BuddyRegistryCommitReceipt, BuddyStorageError> {
        self.ensure_registry_known()?;
        #[cfg(test)]
        let publication =
            write_connection_catalog_with_fault(&self.root, &candidate, self.catalog_fault.take());
        #[cfg(not(test))]
        let publication = write_connection_catalog(&self.root, &candidate);
        match publication {
            Ok(receipt) => {
                self.catalog = candidate;
                Ok(receipt)
            }
            Err(error) => {
                let disposition = error
                    .publication_state()
                    .unwrap_or(BuddyPublicationState::NotPublished);
                if disposition == BuddyPublicationState::Published {
                    self.catalog = candidate;
                } else if disposition == BuddyPublicationState::Unknown {
                    self.registry_unknown = true;
                }
                Err(BuddyStorageError::CatalogCommit {
                    disposition,
                    source: Box::new(error),
                })
            }
        }
    }
}

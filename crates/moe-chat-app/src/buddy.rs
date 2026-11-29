//! Trusted, bounded companion profiles. Persistence and identifier entropy stay
//! in the host adapter; this module owns validation and revision transitions.

use crate::connections::{
    BUDDY_CHAT_REFERENCE, ConnectionCatalog, ConnectionId, ConnectionReference,
};
use crate::{ChatUsageSettings, MAX_SAFE_INTEGER};
use moe_agent_runtime::{ExtensionValue, GatewayError, PresetConfig};
use std::collections::BTreeMap;
use std::error::Error;
use std::fmt;

pub const MAX_BUDDIES: usize = 8;
pub const MAX_BUDDY_ID_BYTES: usize = 64;
pub const MAX_BUDDY_LABEL_CHARS: usize = 64;
pub const MAX_PERSONA_CHARS: usize = 4_096;

const DEFAULT_BUDDY_ID: &str = "offline-companion";
const DEFAULT_LABEL: &str = "离线验收伙伴";
const DEFAULT_PERSONA: &str =
    "离线验收人设：本机离线验收伙伴；回答必须标明离线验收，不冒充真实模型。";

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct BuddyId(String);

impl BuddyId {
    pub fn new(value: impl Into<String>) -> Result<Self, BuddyError> {
        let value = value.into();
        if value.is_empty()
            || value.len() > MAX_BUDDY_ID_BYTES
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
            || !value.as_bytes()[0].is_ascii_alphanumeric()
            || value == "."
            || value == ".."
        {
            return Err(BuddyError::InvalidId);
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// 伙伴聊天用途引用的连接来源。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UsageConnection {
    /// 历史内联端点：完整请求地址随伙伴档案保存，原样发送，不追加路径。
    Inline { endpoint: String, preset_id: String },
    /// 应用级连接预设；地址与协议由连接目录提供。
    Connection(ConnectionId),
}

/// 伙伴的聊天用途配置：引用连接，并独立保存模型与受支持参数。
/// 两个伙伴引用同一连接时，各自的模型与参数互不影响。
#[derive(Clone, Debug, PartialEq)]
pub struct BuddyModelConfiguration {
    connection: UsageConnection,
    model: String,
    parameters: BTreeMap<String, ExtensionValue>,
}

impl BuddyModelConfiguration {
    /// 历史内联配置：完整请求地址与模型随伙伴档案保存，不带参数。
    pub fn new(
        endpoint: impl Into<String>,
        model: impl Into<String>,
        preset_id: impl Into<String>,
    ) -> Result<Self, BuddyError> {
        let endpoint = endpoint.into();
        let preset_id = preset_id.into();
        if endpoint.is_empty() || endpoint.len() > 2_048 || endpoint.chars().any(char::is_control) {
            return Err(BuddyError::InvalidConfiguration);
        }
        validate_identifier(&preset_id, 64).map_err(|_| BuddyError::InvalidConfiguration)?;
        Ok(Self {
            connection: UsageConnection::Inline {
                endpoint,
                preset_id,
            },
            model: validate_model(model.into())?,
            parameters: BTreeMap::new(),
        })
    }

    /// 引用应用级连接的用途配置；参数须在运行层允许集合内。
    pub fn for_connection(
        connection_id: ConnectionId,
        model: impl Into<String>,
        parameters: BTreeMap<String, ExtensionValue>,
    ) -> Result<Self, BuddyError> {
        PresetConfig::validate_parameters(&parameters).map_err(BuddyError::InvalidParameters)?;
        Ok(Self {
            connection: UsageConnection::Connection(connection_id),
            model: validate_model(model.into())?,
            parameters,
        })
    }

    pub fn connection(&self) -> &UsageConnection {
        &self.connection
    }

    /// 应用级连接 ID；历史内联端点配置为 `None`。
    pub fn connection_id(&self) -> Option<&ConnectionId> {
        match &self.connection {
            UsageConnection::Inline { .. } => None,
            UsageConnection::Connection(id) => Some(id),
        }
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn parameters(&self) -> &BTreeMap<String, ExtensionValue> {
        &self.parameters
    }

    /// 历史内联的完整请求地址；连接引用用途为 `None`。
    pub fn endpoint(&self) -> Option<&str> {
        match &self.connection {
            UsageConnection::Inline { endpoint, .. } => Some(endpoint),
            UsageConnection::Connection(_) => None,
        }
    }

    /// 历史内联配置的预设 ID；连接引用用途为 `None`。
    pub fn preset_id(&self) -> Option<&str> {
        match &self.connection {
            UsageConnection::Inline { preset_id, .. } => Some(preset_id),
            UsageConnection::Connection(_) => None,
        }
    }

    /// 解析为实际聊天配置：连接用途按目录取地址，历史内联端点原样使用。
    /// 引用的连接缺失或其协议未适配聊天时明确失败，不回退到其他地址。
    pub fn resolve(
        &self,
        catalog: &ConnectionCatalog,
        persona: &str,
        allow_transmission: bool,
    ) -> Result<ChatUsageSettings, UsageResolveError> {
        let (connection_id, preset_id, label, protocol, endpoint) = match &self.connection {
            UsageConnection::Inline {
                endpoint,
                preset_id,
            } => (
                None,
                preset_id.clone(),
                String::from("我的模型"),
                String::from("openai-compatible"),
                endpoint.clone(),
            ),
            UsageConnection::Connection(id) => {
                let connection = catalog
                    .get(id.as_str())
                    .ok_or(UsageResolveError::ConnectionMissing)?;
                let config = connection.config();
                let endpoint = config
                    .chat_endpoint()
                    .map_err(UsageResolveError::Unsupported)?;
                (
                    Some(id.as_str().to_owned()),
                    id.as_str().to_owned(),
                    config.display_name().to_owned(),
                    config.protocol().to_owned(),
                    endpoint,
                )
            }
        };
        Ok(ChatUsageSettings {
            connection_id,
            preset_id,
            label,
            protocol,
            endpoint,
            model: self.model.clone(),
            parameters: self.parameters.clone(),
            persona: persona.to_owned(),
            allow_transmission,
        })
    }
}

/// 用途无法解析为可发送的聊天配置；原始配置保持不变。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum UsageResolveError {
    /// 引用的连接不在目录中。
    ConnectionMissing,
    /// 连接的协议未适配聊天，或地址无法解析为完整请求路径。
    Unsupported(GatewayError),
}

impl fmt::Display for UsageResolveError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::ConnectionMissing => {
                formatter.write_str("referenced connection is not in the catalog")
            }
            Self::Unsupported(error) => write!(
                formatter,
                "connection cannot resolve a chat endpoint: {error}"
            ),
        }
    }
}

impl Error for UsageResolveError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Unsupported(error) => Some(error),
            Self::ConnectionMissing => None,
        }
    }
}

fn validate_model(model: String) -> Result<String, BuddyError> {
    if model.is_empty() || model.chars().count() > 128 || model.chars().any(char::is_control) {
        return Err(BuddyError::InvalidConfiguration);
    }
    Ok(model)
}

#[derive(Clone, Debug, PartialEq)]
pub struct BuddyProfile {
    id: BuddyId,
    label: String,
    profile_revision: u64,
    persona_revision: u64,
    model_revision: u64,
    persona: String,
    model: Option<BuddyModelConfiguration>,
}

impl BuddyProfile {
    pub fn new(
        id: BuddyId,
        label: impl Into<String>,
        persona: impl Into<String>,
    ) -> Result<Self, BuddyError> {
        let label = validate_label(label.into())?;
        let persona = validate_persona(persona.into())?;
        Ok(Self {
            id,
            label,
            profile_revision: 1,
            persona_revision: 1,
            model_revision: 1,
            persona,
            model: None,
        })
    }

    pub fn id(&self) -> &BuddyId {
        &self.id
    }

    pub fn label(&self) -> &str {
        &self.label
    }

    pub fn profile_revision(&self) -> u64 {
        self.profile_revision
    }

    pub fn persona_revision(&self) -> u64 {
        self.persona_revision
    }

    pub fn model_revision(&self) -> u64 {
        self.model_revision
    }

    pub fn persona(&self) -> &str {
        &self.persona
    }

    pub fn model(&self) -> Option<&BuddyModelConfiguration> {
        self.model.as_ref()
    }

    pub fn with_persisted_state(
        mut self,
        profile_revision: u64,
        persona_revision: u64,
        model_revision: u64,
        model: Option<BuddyModelConfiguration>,
    ) -> Result<Self, BuddyError> {
        validate_revision(profile_revision)?;
        validate_revision(persona_revision)?;
        validate_revision(model_revision)?;
        if persona_revision > model_revision
            || model_revision > profile_revision
            || (model.is_some() && model_revision < 2)
            || (model.is_none() && (model_revision != 1 || persona_revision != 1))
        {
            return Err(BuddyError::InvalidRegistry);
        }
        self.profile_revision = profile_revision;
        self.persona_revision = persona_revision;
        self.model_revision = model_revision;
        self.model = model;
        Ok(self)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuddySummary {
    pub id: String,
    pub label: String,
    pub profile_revision: u64,
    pub persona_revision: u64,
    pub model_revision: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BuddyRegistrySnapshot {
    pub active_buddy_id: Option<String>,
    pub revision: u64,
    pub buddies: Vec<BuddySummary>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct BuddyRegistry {
    active_buddy_id: BuddyId,
    revision: u64,
    buddies: Vec<BuddyProfile>,
}

impl BuddyRegistry {
    pub fn offline_default() -> Self {
        let profile = BuddyProfile::new(
            BuddyId::new(DEFAULT_BUDDY_ID).expect("the built-in identity is valid"),
            DEFAULT_LABEL,
            DEFAULT_PERSONA,
        )
        .expect("the built-in profile is valid");
        Self {
            active_buddy_id: profile.id.clone(),
            revision: 1,
            buddies: vec![profile],
        }
    }

    pub fn restore(
        active_buddy_id: BuddyId,
        revision: u64,
        buddies: Vec<BuddyProfile>,
    ) -> Result<Self, BuddyError> {
        validate_revision(revision)?;
        if buddies.is_empty() || buddies.len() > MAX_BUDDIES {
            return Err(BuddyError::InvalidRegistry);
        }
        let mut found_active = false;
        for (index, profile) in buddies.iter().enumerate() {
            validate_profile(profile)?;
            if profile.profile_revision > revision
                || profile.persona_revision > revision
                || profile.model_revision > revision
            {
                return Err(BuddyError::InvalidRegistry);
            }
            if profile.id == active_buddy_id {
                found_active = true;
            }
            if buddies[..index]
                .iter()
                .any(|previous| previous.id == profile.id)
            {
                return Err(BuddyError::InvalidRegistry);
            }
        }
        if !found_active {
            return Err(BuddyError::InvalidRegistry);
        }
        Ok(Self {
            active_buddy_id,
            revision,
            buddies,
        })
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }

    pub fn active_buddy_id(&self) -> &BuddyId {
        &self.active_buddy_id
    }

    pub fn buddies(&self) -> &[BuddyProfile] {
        &self.buddies
    }

    pub fn profile(&self, id: &BuddyId) -> Option<&BuddyProfile> {
        self.buddies.iter().find(|profile| profile.id == *id)
    }

    pub fn snapshot(&self) -> BuddyRegistrySnapshot {
        BuddyRegistrySnapshot {
            active_buddy_id: Some(self.active_buddy_id.0.clone()),
            revision: self.revision,
            buddies: self
                .buddies
                .iter()
                .map(|profile| BuddySummary {
                    id: profile.id.0.clone(),
                    label: profile.label.clone(),
                    profile_revision: profile.profile_revision,
                    persona_revision: profile.persona_revision,
                    model_revision: profile.model_revision,
                })
                .collect(),
        }
    }

    pub fn create(
        &mut self,
        expected_revision: u64,
        id: BuddyId,
        label: impl Into<String>,
        persona: impl Into<String>,
    ) -> Result<&BuddyProfile, BuddyError> {
        self.check_revision(expected_revision)?;
        if self.buddies.len() >= MAX_BUDDIES {
            return Err(BuddyError::CapacityExceeded);
        }
        if self.profile(&id).is_some() {
            return Err(BuddyError::DuplicateId);
        }
        let profile = BuddyProfile::new(id, label, persona)?;
        let next_revision = next_revision(self.revision)?;
        self.active_buddy_id = profile.id.clone();
        self.buddies.push(profile);
        self.revision = next_revision;
        Ok(self.buddies.last().expect("profile was appended"))
    }

    pub fn switch(&mut self, expected_revision: u64, id: &BuddyId) -> Result<(), BuddyError> {
        self.check_revision(expected_revision)?;
        if self.profile(id).is_none() {
            return Err(BuddyError::NotFound);
        }
        let next_revision = next_revision(self.revision)?;
        self.active_buddy_id = id.clone();
        self.revision = next_revision;
        Ok(())
    }

    pub fn rename(
        &mut self,
        expected_revision: u64,
        id: &BuddyId,
        expected_profile_revision: u64,
        label: impl Into<String>,
    ) -> Result<(), BuddyError> {
        self.check_revision(expected_revision)?;
        let label = validate_label(label.into())?;
        let index = self.profile_index(id)?;
        let profile = &self.buddies[index];
        if profile.profile_revision != expected_profile_revision {
            return Err(BuddyError::StaleProfile);
        }
        let next_registry_revision = next_revision(self.revision)?;
        let next_profile_revision = next_revision(profile.profile_revision)?;
        self.buddies[index].label = label;
        self.buddies[index].profile_revision = next_profile_revision;
        self.revision = next_registry_revision;
        Ok(())
    }

    pub fn commit_configuration(
        &mut self,
        expected_revision: u64,
        id: &BuddyId,
        expected_profile_revision: u64,
        persona: impl Into<String>,
        model: BuddyModelConfiguration,
    ) -> Result<(), BuddyError> {
        self.check_revision(expected_revision)?;
        let persona = validate_persona(persona.into())?;
        let index = self.profile_index(id)?;
        let profile = &self.buddies[index];
        if profile.profile_revision != expected_profile_revision {
            return Err(BuddyError::StaleProfile);
        }
        let next_registry_revision = next_revision(self.revision)?;
        let next_profile_revision = next_revision(profile.profile_revision)?;
        let next_model_revision = next_revision(profile.model_revision)?;
        let next_persona_revision = if profile.persona != persona {
            next_revision(profile.persona_revision)?
        } else {
            profile.persona_revision
        };
        let profile = &mut self.buddies[index];
        profile.persona = persona;
        profile.model = Some(model);
        profile.profile_revision = next_profile_revision;
        profile.persona_revision = next_persona_revision;
        profile.model_revision = next_model_revision;
        self.revision = next_registry_revision;
        Ok(())
    }

    /// 引用指定连接的伙伴聊天用途；删除连接前列出全部引用位置。
    pub fn connection_references(&self, connection_id: &str) -> Vec<ConnectionReference> {
        self.buddies
            .iter()
            .filter(|profile| references_connection(profile, connection_id))
            .map(|profile| ConnectionReference {
                kind: BUDDY_CHAT_REFERENCE,
                owner_id: profile.id.as_str().to_owned(),
                owner_label: profile.label.clone(),
            })
            .collect()
    }

    /// 连接配置变化后，推进全部引用该连接的伙伴的模型配置版本，使各实例
    /// 按新地址重新绑定。人设不变；没有引用时注册表保持不变。
    pub fn touch_connection_usages(
        &mut self,
        expected_revision: u64,
        connection_id: &str,
    ) -> Result<usize, BuddyError> {
        self.check_revision(expected_revision)?;
        let referencing: Vec<bool> = self
            .buddies
            .iter()
            .map(|profile| references_connection(profile, connection_id))
            .collect();
        let touched = referencing.iter().filter(|flag| **flag).count();
        if touched == 0 {
            return Ok(0);
        }
        let next_registry_revision = next_revision(self.revision)?;
        for (profile, references) in self.buddies.iter_mut().zip(referencing) {
            if references {
                profile.profile_revision = next_revision(profile.profile_revision)?;
                profile.model_revision = next_revision(profile.model_revision)?;
            }
        }
        self.revision = next_registry_revision;
        Ok(touched)
    }

    fn check_revision(&self, expected_revision: u64) -> Result<(), BuddyError> {
        if self.revision == expected_revision {
            Ok(())
        } else {
            Err(BuddyError::StaleRegistry)
        }
    }

    fn profile_index(&self, id: &BuddyId) -> Result<usize, BuddyError> {
        self.buddies
            .iter()
            .position(|profile| profile.id == *id)
            .ok_or(BuddyError::NotFound)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BuddyError {
    InvalidId,
    InvalidLabel,
    InvalidPersona,
    InvalidConfiguration,
    /// 用途参数不在运行层允许集合内；保留原始校验错误。
    InvalidParameters(GatewayError),
    InvalidRegistry,
    DuplicateId,
    NotFound,
    StaleRegistry,
    StaleProfile,
    CapacityExceeded,
    RevisionExhausted,
}

impl fmt::Display for BuddyError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::InvalidId => "buddy identifier is invalid",
            Self::InvalidLabel => "buddy label is invalid",
            Self::InvalidPersona => "buddy persona is invalid",
            Self::InvalidConfiguration => "buddy model configuration is invalid",
            Self::InvalidParameters(_) => "buddy usage parameters are invalid",
            Self::InvalidRegistry => "buddy registry is invalid",
            Self::DuplicateId => "buddy identifier already exists",
            Self::NotFound => "buddy was not found",
            Self::StaleRegistry => "buddy registry revision is stale",
            Self::StaleProfile => "buddy profile revision is stale",
            Self::CapacityExceeded => "buddy registry capacity is exhausted",
            Self::RevisionExhausted => "buddy revision is exhausted",
        })
    }
}

impl Error for BuddyError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::InvalidParameters(error) => Some(error),
            _ => None,
        }
    }
}

pub(crate) fn default_persona() -> &'static str {
    DEFAULT_PERSONA
}

fn references_connection(profile: &BuddyProfile, connection_id: &str) -> bool {
    profile
        .model()
        .and_then(|model| model.connection_id())
        .is_some_and(|id| id.as_str() == connection_id)
}

fn validate_profile(profile: &BuddyProfile) -> Result<(), BuddyError> {
    BuddyId::new(profile.id.0.clone())?;
    validate_label(profile.label.clone())?;
    validate_persona(profile.persona.clone())?;
    validate_revision(profile.profile_revision)?;
    validate_revision(profile.persona_revision)?;
    validate_revision(profile.model_revision)?;
    if profile.persona_revision > profile.model_revision
        || profile.model_revision > profile.profile_revision
        || (profile.model.is_some() && profile.model_revision < 2)
        || (profile.model.is_none()
            && (profile.model_revision != 1 || profile.persona_revision != 1))
    {
        return Err(BuddyError::InvalidRegistry);
    }
    Ok(())
}

fn validate_label(value: String) -> Result<String, BuddyError> {
    let count = value.chars().count();
    if value.trim().is_empty()
        || count > MAX_BUDDY_LABEL_CHARS
        || value.chars().any(char::is_control)
    {
        return Err(BuddyError::InvalidLabel);
    }
    Ok(value)
}

fn validate_persona(value: String) -> Result<String, BuddyError> {
    if !valid_persona(&value) {
        return Err(BuddyError::InvalidPersona);
    }
    Ok(value)
}

pub(crate) fn valid_persona(value: &str) -> bool {
    let count = value.chars().count();
    !value.chars().all(char::is_whitespace)
        && count <= MAX_PERSONA_CHARS
        && !value
            .chars()
            .any(|character| character.is_control() && !matches!(character, '\n' | '\r' | '\t'))
}

fn validate_identifier(value: &str, max_bytes: usize) -> Result<(), BuddyError> {
    if value.is_empty()
        || value.len() > max_bytes
        || value.chars().any(char::is_control)
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        || !value.as_bytes()[0].is_ascii_alphanumeric()
    {
        return Err(BuddyError::InvalidConfiguration);
    }
    Ok(())
}

fn validate_revision(revision: u64) -> Result<(), BuddyError> {
    if revision == 0 || revision > MAX_SAFE_INTEGER {
        Err(BuddyError::InvalidRegistry)
    } else {
        Ok(())
    }
}

fn next_revision(revision: u64) -> Result<u64, BuddyError> {
    revision
        .checked_add(1)
        .filter(|next| *next <= MAX_SAFE_INTEGER)
        .ok_or(BuddyError::RevisionExhausted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_profile_rejects_impossible_version_ordering() {
        let profile = BuddyProfile::new(
            BuddyId::new("version-order-fixture").unwrap(),
            "synthetic",
            "synthetic persona",
        )
        .unwrap();
        let model = BuddyModelConfiguration::new(
            "http://127.0.0.1:9/v1/chat/completions",
            "synthetic-model",
            "synthetic-preset",
        )
        .unwrap();
        for (profile_revision, persona_revision, model_revision) in
            [(1, 3, 2), (2, 1, 3), (3, 3, 2)]
        {
            assert_eq!(
                profile.clone().with_persisted_state(
                    profile_revision,
                    persona_revision,
                    model_revision,
                    Some(model.clone()),
                ),
                Err(BuddyError::InvalidRegistry),
            );
        }
        let renamed = profile.with_persisted_state(4, 2, 3, Some(model)).unwrap();
        let restored = BuddyRegistry::restore(renamed.id().clone(), 5, vec![renamed]).unwrap();
        assert_eq!(restored.buddies()[0].profile_revision(), 4);
    }

    #[test]
    fn registry_rejects_duplicate_and_stale_creation_without_advancing() {
        let mut registry = BuddyRegistry::offline_default();
        let original = registry.snapshot();
        let id = BuddyId::new("buddy-test-1").unwrap();
        registry
            .create(original.revision, id.clone(), "first", "first persona")
            .unwrap();
        let committed = registry.snapshot();
        assert_eq!(committed.revision, original.revision + 1);
        assert_eq!(registry.active_buddy_id(), &id);

        assert_eq!(
            registry.create(committed.revision, id, "duplicate", "persona"),
            Err(BuddyError::DuplicateId)
        );
        assert_eq!(
            registry.create(
                original.revision,
                BuddyId::new("buddy-test-2").unwrap(),
                "stale",
                "persona"
            ),
            Err(BuddyError::StaleRegistry)
        );
        assert_eq!(registry.snapshot(), committed);
    }

    #[test]
    fn selection_and_configuration_advance_independent_profile_versions() {
        let mut registry = BuddyRegistry::offline_default();
        let offline_id = registry.active_buddy_id().clone();
        let second = BuddyId::new("buddy-test-2").unwrap();
        registry
            .create(1, second.clone(), "second", "persona one")
            .unwrap();
        let after_create = registry.revision();
        registry.switch(after_create, &offline_id).unwrap();
        let after_switch = registry.revision();
        assert!(after_switch > after_create);

        let profile_revision = registry.profile(&second).unwrap().profile_revision();
        registry
            .commit_configuration(
                after_switch,
                &second,
                profile_revision,
                "persona two",
                BuddyModelConfiguration::new(
                    "http://127.0.0.1:8080/v1/chat/completions",
                    "synthetic-model",
                    "synthetic-preset",
                )
                .unwrap(),
            )
            .unwrap();
        let configured = registry.profile(&second).unwrap().clone();
        assert_eq!(configured.profile_revision(), profile_revision + 1);
        assert_eq!(configured.persona_revision(), 2);
        assert_eq!(configured.model_revision(), 2);
        assert_eq!(configured.persona(), "persona two");
        assert_eq!(
            configured.model().unwrap().preset_id(),
            Some("synthetic-preset")
        );
        assert_eq!(
            configured.model().unwrap().endpoint(),
            Some("http://127.0.0.1:8080/v1/chat/completions")
        );
        assert_eq!(configured.model().unwrap().connection_id(), None);
        assert!(configured.model().unwrap().parameters().is_empty());

        assert_eq!(
            registry.rename(after_switch, &second, profile_revision, "stale"),
            Err(BuddyError::StaleRegistry)
        );
        assert_eq!(
            registry.rename(
                registry.revision(),
                &second,
                profile_revision,
                "stale profile"
            ),
            Err(BuddyError::StaleProfile)
        );
        assert_eq!(registry.profile(&second).unwrap(), &configured);
    }

    #[test]
    fn persona_validation_preserves_multiline_text_and_rejects_other_controls() {
        for persona in ["first\nsecond", "first\rsecond", "first\tsecond", "a\r\nb"] {
            assert_eq!(validate_persona(persona.to_owned()).unwrap(), persona);
        }
        assert_eq!(
            validate_persona(" \r\n\t".to_owned()),
            Err(BuddyError::InvalidPersona)
        );
        assert_eq!(
            validate_persona("a\u{000b}b".to_owned()),
            Err(BuddyError::InvalidPersona)
        );
        assert_eq!(
            validate_persona("x".repeat(MAX_PERSONA_CHARS + 1)),
            Err(BuddyError::InvalidPersona)
        );
    }

    #[test]
    fn registry_capacity_is_fixed_and_new_profiles_start_without_a_model() {
        let mut registry = BuddyRegistry::offline_default();
        for index in 1..MAX_BUDDIES {
            let revision = registry.revision();
            registry
                .create(
                    revision,
                    BuddyId::new(format!("buddy-{index}")).unwrap(),
                    format!("buddy {index}"),
                    format!("persona {index}"),
                )
                .unwrap();
        }
        let new_revision = registry.revision();
        assert_eq!(
            registry.create(
                new_revision,
                BuddyId::new("buddy-over-limit").unwrap(),
                "extra",
                "persona"
            ),
            Err(BuddyError::CapacityExceeded)
        );
        assert_eq!(registry.buddies().len(), MAX_BUDDIES);
        assert!(
            registry
                .buddies()
                .iter()
                .all(|profile| profile.model().is_none()
                    || profile.id() == registry.active_buddy_id())
        );
    }

    fn parameters(entries: &[(&str, ExtensionValue)]) -> BTreeMap<String, ExtensionValue> {
        entries
            .iter()
            .map(|(name, value)| ((*name).to_owned(), value.clone()))
            .collect()
    }

    #[test]
    fn connection_usages_keep_independent_models_and_parameters() {
        let mut registry = BuddyRegistry::offline_default();
        let offline_id = registry.active_buddy_id().clone();
        let shared = ConnectionId::new("conn-shared").unwrap();
        let first = BuddyModelConfiguration::for_connection(
            shared.clone(),
            "model-a",
            parameters(&[("temperature", ExtensionValue::Number(0.7))]),
        )
        .unwrap();
        registry
            .commit_configuration(1, &offline_id, 1, "persona one", first)
            .unwrap();
        let second_id = BuddyId::new("buddy-test-2").unwrap();
        registry
            .create(2, second_id.clone(), "second", "persona two")
            .unwrap();
        let second = BuddyModelConfiguration::for_connection(
            shared.clone(),
            "model-b",
            parameters(&[("max_tokens", ExtensionValue::Integer(256))]),
        )
        .unwrap();
        let second_profile = registry.profile(&second_id).unwrap().profile_revision();
        registry
            .commit_configuration(3, &second_id, second_profile, "persona two", second)
            .unwrap();

        let offline = registry.profile(&offline_id).unwrap().model().unwrap();
        let second = registry.profile(&second_id).unwrap().model().unwrap();
        assert_eq!(offline.connection_id(), Some(&shared));
        assert_eq!(second.connection_id(), Some(&shared));
        assert_eq!(offline.model(), "model-a");
        assert_eq!(second.model(), "model-b");
        assert_eq!(offline.parameters().len(), 1);
        assert_eq!(second.parameters().len(), 1);
        assert!(offline.parameters().contains_key("temperature"));
        assert!(second.parameters().contains_key("max_tokens"));

        // 只改其中一人的参数：另一人的模型与参数保持原值。
        let changed = BuddyModelConfiguration::for_connection(
            shared.clone(),
            "model-a",
            parameters(&[("temperature", ExtensionValue::Number(0.1))]),
        )
        .unwrap();
        registry
            .commit_configuration(4, &offline_id, 2, "persona one", changed)
            .unwrap();
        let offline = registry.profile(&offline_id).unwrap().model().unwrap();
        let second = registry.profile(&second_id).unwrap().model().unwrap();
        assert_eq!(
            offline.parameters().get("temperature"),
            Some(&ExtensionValue::Number(0.1))
        );
        assert_eq!(offline.model(), "model-a");
        assert_eq!(second.model(), "model-b");
        assert_eq!(
            second.parameters().get("max_tokens"),
            Some(&ExtensionValue::Integer(256))
        );
        assert!(second.parameters().get("temperature").is_none());

        let references = registry.connection_references("conn-shared");
        assert_eq!(references.len(), 2);
        assert_eq!(references[0].owner_id, offline_id.as_str());
        assert_eq!(references[0].owner_label, "离线验收伙伴");
        assert_eq!(references[1].owner_id, second_id.as_str());
        assert_eq!(references[0].kind, BUDDY_CHAT_REFERENCE);
        assert!(registry.connection_references("conn-missing").is_empty());
    }

    #[test]
    fn usage_rejects_unsupported_parameters_and_invalid_models() {
        let shared = ConnectionId::new("conn-shared").unwrap();
        assert_eq!(
            BuddyModelConfiguration::for_connection(
                shared.clone(),
                "model",
                parameters(&[("stream", ExtensionValue::Boolean(true))]),
            )
            .err(),
            Some(BuddyError::InvalidParameters(
                GatewayError::UnsupportedParameter
            ))
        );
        assert!(matches!(
            BuddyModelConfiguration::for_connection(shared, "", BTreeMap::new()),
            Err(BuddyError::InvalidConfiguration)
        ));
        assert!(matches!(
            BuddyModelConfiguration::new("", "model", "preset"),
            Err(BuddyError::InvalidConfiguration)
        ));
    }

    #[test]
    fn usage_resolution_takes_the_address_from_the_connection_or_keeps_inline_verbatim() {
        let mut catalog = ConnectionCatalog::empty();
        catalog
            .create(
                1,
                ConnectionId::new("conn-root").unwrap(),
                moe_agent_runtime::ConnectionConfig::new(
                    "Root",
                    "openai-compatible",
                    "https://api.example.com/v1/",
                    moe_agent_runtime::EndpointKind::ServiceRoot,
                )
                .unwrap(),
            )
            .unwrap();
        catalog
            .create(
                2,
                ConnectionId::new("conn-other-protocol").unwrap(),
                moe_agent_runtime::ConnectionConfig::new(
                    "Other",
                    "custom-relay",
                    "https://api.example.com",
                    moe_agent_runtime::EndpointKind::ServiceRoot,
                )
                .unwrap(),
            )
            .unwrap();
        let usage = BuddyModelConfiguration::for_connection(
            ConnectionId::new("conn-root").unwrap(),
            "usage-model",
            parameters(&[("top_p", ExtensionValue::Number(0.9))]),
        )
        .unwrap();
        let resolved = usage.resolve(&catalog, "persona", true).unwrap();
        assert_eq!(resolved.connection_id.as_deref(), Some("conn-root"));
        assert_eq!(resolved.preset_id, "conn-root");
        assert_eq!(resolved.label, "Root");
        assert_eq!(resolved.protocol, "openai-compatible");
        assert_eq!(
            resolved.endpoint,
            "https://api.example.com/v1/chat/completions"
        );
        assert_eq!(resolved.model, "usage-model");
        assert_eq!(resolved.parameters.len(), 1);
        assert!(resolved.allow_transmission);

        let missing = BuddyModelConfiguration::for_connection(
            ConnectionId::new("conn-missing").unwrap(),
            "usage-model",
            BTreeMap::new(),
        )
        .unwrap();
        assert_eq!(
            missing.resolve(&catalog, "persona", false).err(),
            Some(UsageResolveError::ConnectionMissing)
        );
        let unadapted = BuddyModelConfiguration::for_connection(
            ConnectionId::new("conn-other-protocol").unwrap(),
            "usage-model",
            BTreeMap::new(),
        )
        .unwrap();
        assert_eq!(
            unadapted.resolve(&catalog, "persona", false).err(),
            Some(UsageResolveError::Unsupported(
                GatewayError::UnsupportedCapability
            ))
        );

        // 历史内联端点原样进入请求地址，不被追加或改写。
        let inline = BuddyModelConfiguration::new(
            "http://127.0.0.1:9/v1/chat/completions",
            "legacy-model",
            "legacy-preset",
        )
        .unwrap();
        let resolved = inline.resolve(&catalog, "persona", false).unwrap();
        assert_eq!(resolved.connection_id, None);
        assert_eq!(resolved.preset_id, "legacy-preset");
        assert_eq!(resolved.label, "我的模型");
        assert_eq!(resolved.protocol, "openai-compatible");
        assert_eq!(resolved.endpoint, "http://127.0.0.1:9/v1/chat/completions");
        assert_eq!(resolved.model, "legacy-model");
        assert!(resolved.parameters.is_empty());
        assert!(!resolved.allow_transmission);
    }

    #[test]
    fn touching_a_connection_advances_only_referencing_buddies() {
        let mut registry = BuddyRegistry::offline_default();
        let offline_id = registry.active_buddy_id().clone();
        let shared = ConnectionId::new("conn-shared").unwrap();
        registry
            .commit_configuration(
                1,
                &offline_id,
                1,
                crate::buddy::default_persona(),
                BuddyModelConfiguration::for_connection(shared.clone(), "model-a", BTreeMap::new())
                    .unwrap(),
            )
            .unwrap();
        let second_id = BuddyId::new("buddy-test-2").unwrap();
        registry
            .create(2, second_id.clone(), "second", "persona")
            .unwrap();
        let third_id = BuddyId::new("buddy-test-3").unwrap();
        registry
            .create(3, third_id.clone(), "third", "persona")
            .unwrap();
        let third_profile = registry.profile(&third_id).unwrap().profile_revision();
        registry
            .commit_configuration(
                4,
                &third_id,
                third_profile,
                "third persona",
                BuddyModelConfiguration::new(
                    "http://127.0.0.1:9/v1/chat/completions",
                    "legacy-model",
                    "legacy-preset",
                )
                .unwrap(),
            )
            .unwrap();
        let before = registry.buddies().to_vec();
        assert_eq!(registry.revision(), 5);

        assert_eq!(
            registry.touch_connection_usages(4, "conn-shared"),
            Err(BuddyError::StaleRegistry)
        );
        assert_eq!(registry.touch_connection_usages(5, "conn-missing"), Ok(0));
        assert_eq!(registry.revision(), 5);
        assert_eq!(registry.touch_connection_usages(5, "conn-shared"), Ok(1));
        assert_eq!(registry.revision(), 6);
        let after = registry.buddies();
        assert_eq!(
            after[0].profile_revision(),
            before[0].profile_revision() + 1
        );
        assert_eq!(after[0].model_revision(), before[0].model_revision() + 1);
        assert_eq!(after[0].persona_revision(), before[0].persona_revision());
        assert_eq!(after[1], before[1]);
        assert_eq!(after[2], before[2]);
    }
}

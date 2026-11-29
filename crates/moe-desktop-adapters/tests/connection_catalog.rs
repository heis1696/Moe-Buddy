//! C1 应用级连接目录的存档行为。全部使用合成配置与临时目录，不访问网络：
//! 空目录新建连接、两个伙伴共用且参数独立、编辑连接传播到全部引用伙伴、
//! 删除前列出引用、重开只恢复非秘密配置、绑定携带选中时的连接版本，
//! 以及旧版档案原样可读。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use moe_agent_runtime::{ConnectionConfig, EndpointKind, ExtensionValue, GatewayError};
use moe_chat_app::{
    Action, BuddyModelConfiguration, BuddyProfile, ChatStatus, ChatUsageSettings, ConnectionError,
    ConnectionId, PanelKind, UsageResolveError,
};
use moe_desktop_adapters::storage::{
    BuddyPublicationState, BuddyStorage, BuddyStorageError, UsageBindingFence,
    load_buddy_profile_at, load_buddy_registry_at, load_settings_at,
};

const FIRST_PERSONA: &str =
    "离线验收人设：本机离线验收伙伴；回答必须标明离线验收，不冒充真实模型。";

fn directory() -> PathBuf {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).unwrap();
    std::env::temp_dir().join(format!(
        "connection-catalog-synthetic-{:032x}",
        u128::from_le_bytes(bytes)
    ))
}

fn config(name: &str, endpoint: &str) -> ConnectionConfig {
    ConnectionConfig::new(
        name,
        "openai-compatible",
        endpoint,
        EndpointKind::ServiceRoot,
    )
    .unwrap()
}

fn parameters(entries: &[(&str, ExtensionValue)]) -> BTreeMap<String, ExtensionValue> {
    entries
        .iter()
        .map(|(name, value)| ((*name).to_owned(), value.clone()))
        .collect()
}

fn read(root: &Path, name: &str) -> String {
    std::fs::read_to_string(root.join(name)).unwrap()
}

/// `NotPublished` 包装只描述发布状态；被拒绝的具体原因在 source 里。
fn rejected(error: BuddyStorageError) -> BuddyStorageError {
    match error {
        BuddyStorageError::RegistryCommit {
            disposition: BuddyPublicationState::NotPublished,
            source,
        }
        | BuddyStorageError::CatalogCommit {
            disposition: BuddyPublicationState::NotPublished,
            source,
        } => *source,
        other => other,
    }
}

fn send_offline(app: &mut moe_chat_app::ChatApplication, text: &str, now: u64) {
    app.dispatch(Action::SetDraft(text.to_owned()), now)
        .unwrap();
    app.dispatch(Action::Send, now + 1).unwrap();
}

fn create_buddy(storage: &mut BuddyStorage, label: &str, persona: &str, now: u64) -> String {
    let revision = storage.registry_snapshot().unwrap().revision;
    storage
        .create_buddy(revision, label, persona, now)
        .unwrap()
        .registry
        .active_buddy_id
        .unwrap()
}

/// 目录中该连接的当前版本：相当于表单在最新目录快照上选中连接。
fn connection_version(storage: &BuddyStorage, connection: &str) -> u64 {
    storage
        .connection_catalog()
        .unwrap()
        .connections
        .iter()
        .find(|entry| entry.id == connection)
        .expect("connection is in the catalog")
        .version
}

#[allow(clippy::too_many_arguments)]
fn bind(
    storage: &mut BuddyStorage,
    buddy_id: &str,
    persona: &str,
    connection: &str,
    model: &str,
    entries: &[(&str, ExtensionValue)],
    allow_transmission: bool,
    now: u64,
) -> ChatUsageSettings {
    let revision = storage.registry_snapshot().unwrap().revision;
    let version = connection_version(storage, connection);
    storage
        .bind_chat_usage(
            buddy_id,
            UsageBindingFence {
                expected_buddies_revision: revision,
                expected_connection_version: version,
            },
            BuddyModelConfiguration::for_connection(
                ConnectionId::new(connection).unwrap(),
                model,
                parameters(entries),
            )
            .unwrap(),
            persona,
            allow_transmission,
            now,
        )
        .unwrap()
        .usage
}

fn assert_no_secrets(root: &Path) {
    for name in ["buddies.v1", "connections.v1"] {
        let text = read(root, name);
        assert!(!text.contains("apiKey"), "{name} must not hold credentials");
        assert!(
            !text.contains("allowTransmission"),
            "{name} must not hold consent"
        );
        assert!(!text.contains("transmissionAllowed"));
    }
}

#[test]
fn empty_directory_creates_one_connection_shared_by_two_buddies_with_independent_usage() {
    let root = directory();
    let (offline_id, second_id, connection_id) = {
        let mut storage = BuddyStorage::open(&root, 900, 10_000).unwrap();
        let initial = storage.connection_catalog().unwrap();
        assert!(initial.connections.is_empty());
        assert_eq!(initial.revision, 1);
        assert!(!root.join("connections.v1").exists());

        let created = storage
            .create_connection(1, config("DeepSeek", "https://api.deepseek.com"))
            .unwrap();
        let connection_id = created.connection.id.clone();
        assert_eq!(created.catalog.revision, 2);
        assert_eq!(created.publication.revision, 2);
        assert!(created.publication.file_synced);
        assert!(created.registry_publication.is_none());
        assert!(created.affected_buddies.is_empty());
        assert!(root.join("connections.v1").exists());
        assert!(!root.join("connections.pending").exists());

        // 目录修订是栅栏：过期修订不创建第二条连接。
        let before = read(&root, "connections.v1");
        let stale = storage
            .create_connection(1, config("Stale", "https://api.example.com"))
            .unwrap_err();
        assert_eq!(
            stale.publication_state(),
            Some(BuddyPublicationState::NotPublished)
        );
        assert!(matches!(
            rejected(stale),
            BuddyStorageError::Catalog(ConnectionError::StaleCatalog)
        ));
        assert_eq!(read(&root, "connections.v1"), before);

        let offline_id = storage.active_buddy_id().unwrap().to_owned();
        let second_id = create_buddy(&mut storage, "second", "second persona", 10_002);
        let second_usage = bind(
            &mut storage,
            &second_id,
            "second persona",
            &connection_id,
            "deepseek-chat",
            &[("temperature", ExtensionValue::Number(0.7))],
            true,
            10_003,
        );
        assert_eq!(
            second_usage.endpoint,
            "https://api.deepseek.com/chat/completions"
        );
        storage
            .switch_buddy(
                &offline_id,
                storage.registry_snapshot().unwrap().revision,
                10_004,
            )
            .unwrap();
        bind(
            &mut storage,
            &offline_id,
            FIRST_PERSONA,
            &connection_id,
            "deepseek-flash",
            &[
                ("temperature", ExtensionValue::Number(0.2)),
                ("max_tokens", ExtensionValue::Integer(512)),
            ],
            true,
            10_005,
        );
        let references = storage.connection_references(&connection_id).unwrap();
        assert_eq!(references.len(), 2);
        let labels: Vec<&str> = references
            .iter()
            .map(|item| item.owner_label.as_str())
            .collect();
        assert_eq!(labels, ["离线验收伙伴", "second"]);
        for buddy in [&offline_id, &second_id] {
            let snapshot = storage.application_mut(buddy).unwrap().snapshot();
            assert_eq!(snapshot.active_preset, connection_id);
            assert_eq!(snapshot.mode, "online");
            assert!(snapshot.external_transmission_allowed);
        }

        // 只改其中一人的参数：另一人的模型与参数保持原值。
        bind(
            &mut storage,
            &offline_id,
            FIRST_PERSONA,
            &connection_id,
            "deepseek-flash",
            &[("temperature", ExtensionValue::Number(0.9))],
            true,
            10_006,
        );
        let second_after = storage.chat_usage_settings(&second_id).unwrap().unwrap();
        assert_eq!(second_after.model, "deepseek-chat");
        assert_eq!(
            second_after.parameters.get("temperature"),
            Some(&ExtensionValue::Number(0.7))
        );
        assert_eq!(second_after.parameters.len(), 1);
        assert_no_secrets(&root);
        (offline_id, second_id, connection_id)
    };

    // 重开：非秘密配置恢复，许可不恢复；凭据从未进入存档。
    let storage = BuddyStorage::open(&root, 901, 20_000).unwrap();
    let catalog = storage.connection_catalog().unwrap();
    assert_eq!(catalog.revision, 2);
    assert_eq!(catalog.connections.len(), 1);
    let restored = &catalog.connections[0];
    assert_eq!(restored.id, connection_id);
    assert_eq!(restored.name, "DeepSeek");
    assert_eq!(restored.protocol, "openai-compatible");
    assert_eq!(restored.endpoint, "https://api.deepseek.com");
    assert_eq!(restored.endpoint_kind, EndpointKind::ServiceRoot);
    assert_eq!(restored.version, 1);

    let offline = storage.chat_usage_settings(&offline_id).unwrap().unwrap();
    assert_eq!(
        offline.connection_id.as_deref(),
        Some(connection_id.as_str())
    );
    assert_eq!(offline.model, "deepseek-flash");
    assert_eq!(
        offline.parameters.get("temperature"),
        Some(&ExtensionValue::Number(0.9))
    );
    assert_eq!(offline.parameters.len(), 1);
    assert_eq!(
        offline.endpoint,
        "https://api.deepseek.com/chat/completions"
    );
    assert!(!offline.allow_transmission);
    let second = storage.chat_usage_settings(&second_id).unwrap().unwrap();
    assert_eq!(second.model, "deepseek-chat");
    assert_eq!(
        second.parameters.get("temperature"),
        Some(&ExtensionValue::Number(0.7))
    );
    let snapshot = storage.active_application().unwrap().snapshot();
    assert_eq!(snapshot.mode, "online");
    assert_eq!(snapshot.active_preset, connection_id);
    assert!(!snapshot.external_transmission_allowed);
    drop(storage);
    assert_no_secrets(&root);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn editing_a_connection_rebinds_every_referencing_buddy_and_revokes_consent_on_move() {
    let root = directory();
    let mut storage = BuddyStorage::open(&root, 910, 10_000).unwrap();
    let first = storage.active_buddy_id().unwrap().to_owned();
    let connection_id = storage
        .create_connection(1, config("Shared", "https://api.example.com"))
        .unwrap()
        .connection
        .id;
    bind(
        &mut storage,
        &first,
        FIRST_PERSONA,
        &connection_id,
        "model-a",
        &[("temperature", ExtensionValue::Number(0.5))],
        true,
        10_001,
    );
    let second = create_buddy(&mut storage, "second", "second persona", 10_002);
    bind(
        &mut storage,
        &second,
        "second persona",
        &connection_id,
        "model-b",
        &[],
        true,
        10_003,
    );
    let third = create_buddy(&mut storage, "third", "third persona", 10_004);
    let untouched = storage.buddy_profile(&third).unwrap();
    let buddies_revision = storage.registry_snapshot().unwrap().revision;

    // 只改名称：请求地址不变，两个引用伙伴的发送许可都保留。
    let renamed = storage
        .update_connection(
            2,
            buddies_revision,
            &connection_id,
            1,
            config("Renamed", "https://api.example.com"),
            false,
        )
        .unwrap();
    assert!(!renamed.destination_changed);
    assert_eq!(renamed.affected_buddies, [first.clone(), second.clone()]);
    assert!(renamed.registry_publication.is_some());
    assert_eq!(renamed.registry.revision, buddies_revision + 1);
    for buddy in [&first, &second] {
        let snapshot = storage.application_mut(buddy).unwrap().snapshot();
        assert!(snapshot.external_transmission_allowed);
        assert_eq!(
            storage.chat_usage_settings(buddy).unwrap().unwrap().label,
            "Renamed"
        );
    }
    assert_eq!(storage.buddy_profile(&third).unwrap(), untouched);

    // 改地址：两个引用伙伴都按新地址重新绑定并收回许可；未引用伙伴不变。
    let moved = storage
        .update_connection(
            renamed.catalog.revision,
            renamed.registry.revision,
            &connection_id,
            renamed.connection.version,
            config("Renamed", "https://api.example.com/v1"),
            false,
        )
        .unwrap();
    assert!(moved.destination_changed);
    assert_eq!(moved.affected_buddies.len(), 2);
    for buddy in [&first, &second] {
        let usage = storage.chat_usage_settings(buddy).unwrap().unwrap();
        assert_eq!(
            usage.endpoint,
            "https://api.example.com/v1/chat/completions"
        );
        let snapshot = storage.application_mut(buddy).unwrap().snapshot();
        assert_eq!(snapshot.active_preset, connection_id);
        assert!(!snapshot.external_transmission_allowed);
    }
    assert_eq!(storage.buddy_profile(&third).unwrap(), untouched);

    // 过期的目录修订、连接版本或伙伴修订，以及无法解析的协议：整次编辑不执行。
    let catalog_bytes = read(&root, "connections.v1");
    let registry_bytes = read(&root, "buddies.v1");
    let current_catalog = moved.catalog.revision;
    let current_registry = moved.registry.revision;
    let version = moved.connection.version;
    let stale_catalog = storage
        .update_connection(
            current_catalog - 1,
            current_registry,
            &connection_id,
            version,
            config("Stale", "https://api.example.com/v1"),
            false,
        )
        .unwrap_err();
    assert_eq!(
        stale_catalog.publication_state(),
        Some(BuddyPublicationState::NotPublished)
    );
    assert!(matches!(
        rejected(stale_catalog),
        BuddyStorageError::Catalog(ConnectionError::StaleCatalog)
    ));
    assert!(matches!(
        rejected(
            storage
                .update_connection(
                    current_catalog,
                    current_registry,
                    &connection_id,
                    version - 1,
                    config("Stale", "https://api.example.com/v1"),
                    false
                )
                .unwrap_err()
        ),
        BuddyStorageError::Catalog(ConnectionError::StaleConnection)
    ));
    assert!(matches!(
        rejected(
            storage
                .update_connection(
                    current_catalog,
                    current_registry - 1,
                    &connection_id,
                    version,
                    config("Stale", "https://api.example.com/v1"),
                    false
                )
                .unwrap_err()
        ),
        BuddyStorageError::Registry(moe_chat_app::BuddyError::StaleRegistry)
    ));
    let unresolvable = ConnectionConfig::new(
        "Relay",
        "custom-relay",
        "https://api.example.com",
        EndpointKind::ServiceRoot,
    )
    .unwrap();
    let unresolvable = storage
        .update_connection(
            current_catalog,
            current_registry,
            &connection_id,
            version,
            unresolvable,
            false,
        )
        .unwrap_err();
    assert_eq!(
        unresolvable.publication_state(),
        Some(BuddyPublicationState::NotPublished)
    );
    assert!(matches!(
        rejected(unresolvable),
        BuddyStorageError::Usage(UsageResolveError::Unsupported(
            GatewayError::UnsupportedCapability
        ))
    ));
    assert!(
        storage
            .update_connection(
                current_catalog,
                current_registry,
                "conn-missing",
                version,
                config("Missing", "https://api.example.com"),
                false
            )
            .is_err()
    );
    assert_eq!(read(&root, "connections.v1"), catalog_bytes);
    assert_eq!(read(&root, "buddies.v1"), registry_bytes);
    assert_eq!(
        storage
            .chat_usage_settings(&first)
            .unwrap()
            .unwrap()
            .endpoint,
        "https://api.example.com/v1/chat/completions"
    );
    assert_no_secrets(&root);
    drop(storage);
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn deleting_a_referenced_connection_lists_every_reference_until_unbound() {
    let root = directory();
    let mut storage = BuddyStorage::open(&root, 930, 10_000).unwrap();
    let first = storage.active_buddy_id().unwrap().to_owned();
    let shared = storage
        .create_connection(1, config("Shared", "https://api.example.com"))
        .unwrap()
        .connection;
    let other = storage
        .create_connection(2, config("Other", "https://other.example.com"))
        .unwrap()
        .connection;
    bind(
        &mut storage,
        &first,
        FIRST_PERSONA,
        &shared.id,
        "model-a",
        &[],
        true,
        10_001,
    );
    let second = create_buddy(&mut storage, "second", "second persona", 10_002);
    bind(
        &mut storage,
        &second,
        "second persona",
        &shared.id,
        "model-b",
        &[],
        false,
        10_003,
    );
    let catalog_bytes = read(&root, "connections.v1");
    let registry_bytes = read(&root, "buddies.v1");

    let blocked = storage
        .delete_connection(3, &shared.id, shared.version)
        .unwrap_err();
    assert_eq!(
        blocked.publication_state(),
        Some(BuddyPublicationState::NotPublished)
    );
    let blocked = rejected(blocked);
    let references = match &blocked {
        BuddyStorageError::Catalog(ConnectionError::InUse(references)) => references.clone(),
        other => panic!("expected an in-use rejection, got {other:?}"),
    };
    assert_eq!(references.len(), 2);
    assert_eq!(references[0].owner_id, first);
    assert_eq!(references[0].owner_label, "离线验收伙伴");
    assert_eq!(references[1].owner_id, second);
    assert_eq!(references[1].owner_label, "second");
    assert_eq!(references[0].kind, moe_chat_app::BUDDY_CHAT_REFERENCE);
    let message = blocked.to_string();
    assert!(
        message.contains("离线验收伙伴") && message.contains("second"),
        "{message}"
    );
    assert_eq!(read(&root, "connections.v1"), catalog_bytes);
    assert_eq!(read(&root, "buddies.v1"), registry_bytes);
    assert_eq!(storage.connection_catalog().unwrap().connections.len(), 2);

    // 过期版本同样拒绝，且不透露为“已删除”。
    assert!(matches!(
        rejected(
            storage
                .delete_connection(3, &shared.id, shared.version + 1)
                .unwrap_err()
        ),
        BuddyStorageError::Catalog(ConnectionError::StaleConnection)
    ));

    // 第一个伙伴改用另一条连接后，仍列出剩下的引用。
    storage
        .switch_buddy(
            &first,
            storage.registry_snapshot().unwrap().revision,
            10_004,
        )
        .unwrap();
    bind(
        &mut storage,
        &first,
        FIRST_PERSONA,
        &other.id,
        "model-a",
        &[],
        false,
        10_004,
    );
    let still_blocked = rejected(
        storage
            .delete_connection(3, &shared.id, shared.version)
            .unwrap_err(),
    );
    let references = match &still_blocked {
        BuddyStorageError::Catalog(ConnectionError::InUse(references)) => references.clone(),
        other => panic!("expected an in-use rejection, got {other:?}"),
    };
    assert_eq!(references.len(), 1);
    assert_eq!(references[0].owner_id, second);

    // 两个伙伴都不再引用后才能删除；删除不改动伙伴档案。
    storage
        .switch_buddy(
            &second,
            storage.registry_snapshot().unwrap().revision,
            10_004,
        )
        .unwrap();
    bind(
        &mut storage,
        &second,
        "second persona",
        &other.id,
        "model-b",
        &[],
        false,
        10_005,
    );
    let registry_bytes = read(&root, "buddies.v1");
    let deleted = storage
        .delete_connection(3, &shared.id, shared.version)
        .unwrap();
    assert_eq!(deleted.connection.id, shared.id);
    assert!(deleted.registry_publication.is_none());
    assert_eq!(read(&root, "buddies.v1"), registry_bytes);
    let catalog = storage.connection_catalog().unwrap();
    assert_eq!(catalog.revision, 4);
    assert_eq!(catalog.connections.len(), 1);
    assert_eq!(catalog.connections[0].id, other.id);
    drop(storage);

    let storage = BuddyStorage::open(&root, 931, 20_000).unwrap();
    let catalog = storage.connection_catalog().unwrap();
    assert_eq!(catalog.revision, 4);
    assert_eq!(catalog.connections.len(), 1);
    assert_eq!(
        storage
            .chat_usage_settings(&second)
            .unwrap()
            .unwrap()
            .endpoint,
        "https://other.example.com/chat/completions"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn legacy_archive_keeps_the_buddy_model_binding_and_message_sessions_readable() {
    let root = directory();
    let legacy_endpoint = "https://relay.example.com/v1/chat/completions";
    let original_messages = {
        let mut storage = BuddyStorage::open(&root, 940, 10_000).unwrap();
        let app = storage.active_application_mut().unwrap();
        app.dispatch(Action::Open(PanelKind::Chat), 10_000).unwrap();
        send_offline(app, "legacy first turn", 10_001);
        send_offline(app, "legacy second turn", 10_003);
        app.snapshot()
            .chat
            .messages
            .into_iter()
            .map(|message| (message.role.as_str(), message.text))
            .collect::<Vec<_>>()
    };
    let legacy = serde_json::json!({
        "version": 1, "revision": 4, "activeBuddyId": "offline-companion",
        "buddies": [
            {"id": "offline-companion", "label": "Legacy first", "profileRevision": 2,
             "personaRevision": 2, "modelRevision": 2, "persona": "legacy persona",
             "model": {"endpoint": legacy_endpoint, "model": "legacy-model", "presetId": "legacy-preset"}},
            {"id": "legacy-second", "label": "Legacy second", "profileRevision": 2,
             "personaRevision": 1, "modelRevision": 2, "persona": "second persona",
             "model": {"endpoint": "https://other.example.org/custom", "model": "second-model", "presetId": "legacy-preset"}}
        ]
    });
    std::fs::write(
        root.join("buddies.v1"),
        serde_json::to_vec(&legacy).unwrap(),
    )
    .unwrap();
    assert!(!root.join("connections.v1").exists());
    let registry_bytes = read(&root, "buddies.v1");
    assert_eq!(
        legacy["buddies"][0]["model"],
        serde_json::json!({
            "endpoint": legacy_endpoint,
            "model": "legacy-model",
            "presetId": "legacy-preset",
        })
    );

    let mut storage = BuddyStorage::open(&root, 941, 20_000).unwrap();
    // 会话正文由聊天面板的展示缓存给出；打开面板不触碰存档。
    storage
        .active_application_mut()
        .unwrap()
        .dispatch(Action::Open(PanelKind::Chat), 20_000)
        .unwrap();
    assert_eq!(
        storage.active_buddy_id().unwrap(),
        "offline-companion",
        "旧档的原伙伴保持为当前伙伴"
    );
    let snapshot = storage.active_application().unwrap().snapshot();
    assert_eq!(snapshot.companion, "offline-companion");
    assert_eq!(snapshot.mode, "online");
    assert_eq!(snapshot.active_preset, "legacy-preset");
    assert!(!snapshot.external_transmission_allowed);
    assert_eq!(snapshot.chat.status, ChatStatus::Ready);
    let restored: Vec<_> = snapshot
        .chat
        .messages
        .into_iter()
        .map(|message| (message.role.as_str(), message.text))
        .collect();
    assert_eq!(restored, original_messages);
    assert_eq!(restored.len(), 4);
    assert_eq!(restored[0], ("user", "legacy first turn".to_owned()));
    assert_eq!(restored[2], ("user", "legacy second turn".to_owned()));
    for (role, text) in [&restored[1], &restored[3]] {
        assert_eq!(*role, "assistant");
        assert!(!text.is_empty());
    }
    let usage = storage
        .chat_usage_settings("offline-companion")
        .unwrap()
        .unwrap();
    assert_eq!(usage.connection_id, None);
    assert_eq!(usage.preset_id, "legacy-preset");
    // 历史完整端点原样进入请求地址，不被追加或改写。
    assert_eq!(usage.endpoint, legacy_endpoint);
    assert_eq!(usage.model, "legacy-model");
    assert_eq!(usage.persona, "legacy persona");
    assert!(!usage.allow_transmission);
    assert!(storage.connection_catalog().unwrap().connections.is_empty());
    drop(storage);

    // 打开旧档不写任何文件，也不凭空创建连接目录。
    assert_eq!(read(&root, "buddies.v1"), registry_bytes);
    assert!(!root.join("connections.v1").exists());

    // 旧入口继续读取同一份内联绑定。
    let settings = load_settings_at(&root).unwrap().unwrap();
    assert_eq!(settings.endpoint, legacy_endpoint);
    assert_eq!(settings.model, "legacy-model");
    assert!(!settings.allow_transmission);
    let profile: BuddyProfile = load_buddy_profile_at(&root, "offline-companion").unwrap();
    assert_eq!(profile.model().unwrap().endpoint(), Some(legacy_endpoint));
    assert_eq!(profile.model().unwrap().preset_id(), Some("legacy-preset"));
    assert_eq!(profile.persona(), "legacy persona");
    let second = load_buddy_profile_at(&root, "legacy-second").unwrap();
    let second_model = second.model().unwrap();
    assert_eq!(second_model.preset_id(), Some("legacy-preset"));
    assert_eq!(second_model.model(), "second-model");
    assert_eq!(
        second_model.endpoint(),
        Some("https://other.example.org/custom")
    );

    // 旧档之后照常新建连接：档案升级为 v2 载荷，内联绑定与会话保持不变。
    let mut storage = BuddyStorage::open(&root, 942, 30_000).unwrap();
    let created = storage
        .create_connection(1, config("New", "https://api.example.com"))
        .unwrap();
    assert!(created.registry_publication.is_none());
    assert_eq!(storage.connection_catalog().unwrap().revision, 2);
    drop(storage);
    assert_eq!(
        read(&root, "buddies.v1"),
        registry_bytes,
        "新建连接不改写伙伴档案"
    );
    assert!(load_buddy_registry_at(&root).is_ok());
    let mut storage = BuddyStorage::open(&root, 943, 40_000).unwrap();
    storage
        .active_application_mut()
        .unwrap()
        .dispatch(Action::Open(PanelKind::Chat), 40_000)
        .unwrap();
    assert_eq!(
        storage
            .chat_usage_settings("offline-companion")
            .unwrap()
            .unwrap()
            .endpoint,
        legacy_endpoint
    );
    assert_eq!(
        storage
            .active_application()
            .unwrap()
            .snapshot()
            .chat
            .messages
            .len(),
        4
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn v2_payload_round_trips_usage_and_refuses_dangling_or_pending_archives() {
    let root = directory();
    let connection_id;
    {
        let mut storage = BuddyStorage::open(&root, 950, 10_000).unwrap();
        let buddy_id = storage.active_buddy_id().unwrap().to_owned();
        connection_id = storage
            .create_connection(1, config("Shared", "https://api.example.com"))
            .unwrap()
            .connection
            .id;
        bind(
            &mut storage,
            &buddy_id,
            FIRST_PERSONA,
            &connection_id,
            "deepseek-flash",
            &[
                ("temperature", ExtensionValue::Number(0.4)),
                ("max_tokens", ExtensionValue::Integer(1024)),
                ("seed", ExtensionValue::Integer(9_007_199_254_740_993)),
                ("reasoning_effort", ExtensionValue::Text("high".into())),
            ],
            true,
            10_001,
        );
    }
    let registry_bytes = read(&root, "buddies.v1");
    let registry: serde_json::Value = serde_json::from_str(&registry_bytes).unwrap();
    assert_eq!(registry["version"], 2);
    let model = &registry["buddies"][0]["model"];
    assert_eq!(model["connectionId"], connection_id);
    assert_eq!(model["model"], "deepseek-flash");
    assert_eq!(
        model["parameters"]["temperature"],
        serde_json::json!({ "kind": "number", "value": 0.4 })
    );
    assert_eq!(
        model["parameters"]["max_tokens"],
        serde_json::json!({ "kind": "integer", "value": 1024 })
    );
    // 超出 JavaScript 安全整数的种子在存档里保真为 JSON 整数，不丢精度。
    assert_eq!(
        model["parameters"]["seed"],
        serde_json::json!({ "kind": "integer", "value": 9_007_199_254_740_993_i64 })
    );
    assert_eq!(
        model["parameters"]["reasoning_effort"],
        serde_json::json!({ "kind": "text", "value": "high" })
    );
    assert_no_secrets(&root);
    let catalog_bytes = read(&root, "connections.v1");

    // 重开后参数逐项保真。
    let storage = BuddyStorage::open(&root, 951, 20_000).unwrap();
    let usage = storage
        .chat_usage_settings("offline-companion")
        .unwrap()
        .unwrap();
    assert_eq!(
        usage.parameters.get("seed"),
        Some(&ExtensionValue::Integer(9_007_199_254_740_993))
    );
    assert_eq!(
        usage.parameters.get("max_tokens"),
        Some(&ExtensionValue::Integer(1024))
    );
    drop(storage);

    // 悬空引用：档案引用的连接不在目录中，拒绝打开并保留现场。
    let mut catalog: serde_json::Value = serde_json::from_str(&catalog_bytes).unwrap();
    catalog["connections"] = serde_json::json!([]);
    std::fs::write(
        root.join("connections.v1"),
        serde_json::to_vec(&catalog).unwrap(),
    )
    .unwrap();
    let dangling_bytes = read(&root, "connections.v1");
    assert!(matches!(
        BuddyStorage::open(&root, 952, 30_000),
        Err(BuddyStorageError::ConnectionMissing)
    ));
    assert!(matches!(
        load_buddy_registry_at(&root),
        Err(BuddyStorageError::ConnectionMissing)
    ));
    assert!(load_settings_at(&root).is_err());
    assert_eq!(read(&root, "connections.v1"), dangling_bytes);
    assert_eq!(read(&root, "buddies.v1"), registry_bytes);
    std::fs::write(root.join("connections.v1"), &catalog_bytes).unwrap();

    // 目录缺失而档案仍引用连接：同样拒绝，不创建空目录顶替。
    std::fs::remove_file(root.join("connections.v1")).unwrap();
    assert!(matches!(
        BuddyStorage::open(&root, 953, 30_000),
        Err(BuddyStorageError::ConnectionMissing)
    ));
    assert!(!root.join("connections.v1").exists());
    std::fs::write(root.join("connections.v1"), &catalog_bytes).unwrap();

    // 未完成的目录发布：保留现场并拒绝，直到调用方处置。
    std::fs::write(root.join("connections.pending"), b"partial").unwrap();
    assert!(matches!(
        BuddyStorage::open(&root, 954, 30_000),
        Err(BuddyStorageError::PendingConnections)
    ));
    assert!(matches!(
        load_buddy_registry_at(&root),
        Err(BuddyStorageError::PendingConnections)
    ));
    assert_eq!(
        std::fs::read(root.join("connections.pending")).unwrap(),
        b"partial"
    );
    std::fs::remove_file(root.join("connections.pending")).unwrap();

    // v1 载荷不允许连接用途；未知版本一律拒绝。
    let mut as_v1 = registry.clone();
    as_v1["version"] = serde_json::Value::from(1);
    std::fs::write(root.join("buddies.v1"), serde_json::to_vec(&as_v1).unwrap()).unwrap();
    assert!(matches!(
        load_buddy_registry_at(&root),
        Err(BuddyStorageError::InvalidArchive)
    ));
    let mut unknown = registry.clone();
    unknown["version"] = serde_json::Value::from(3);
    std::fs::write(
        root.join("buddies.v1"),
        serde_json::to_vec(&unknown).unwrap(),
    )
    .unwrap();
    assert!(matches!(
        load_buddy_registry_at(&root),
        Err(BuddyStorageError::InvalidArchive)
    ));
    std::fs::write(root.join("buddies.v1"), &registry_bytes).unwrap();
    assert!(load_buddy_registry_at(&root).is_ok());
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn clearing_a_connection_credential_revokes_consent_for_every_referencing_buddy() {
    let root = directory();
    let mut storage = BuddyStorage::open(&root, 960, 10_000).unwrap();
    let first = storage.active_buddy_id().unwrap().to_owned();
    let connection = storage
        .create_connection(1, config("Shared", "https://api.example.com"))
        .unwrap()
        .connection;
    bind(
        &mut storage,
        &first,
        FIRST_PERSONA,
        &connection.id,
        "model-a",
        &[],
        true,
        10_001,
    );
    let second = create_buddy(&mut storage, "second", "second persona", 10_002);
    bind(
        &mut storage,
        &second,
        "second persona",
        &connection.id,
        "model-b",
        &[],
        true,
        10_003,
    );
    let _third = create_buddy(&mut storage, "third", "third persona", 10_004);
    let before_third = storage.buddy_profile(&_third).unwrap();

    // 宿主清除了连接凭据：地址不变，但发送许可以凭据为前提，引用伙伴的许可一并收回。
    let cleared = storage
        .update_connection(
            2,
            storage.registry_snapshot().unwrap().revision,
            &connection.id,
            connection.version,
            config("Shared", "https://api.example.com"),
            true,
        )
        .unwrap();
    assert!(!cleared.destination_changed);
    assert_eq!(cleared.affected_buddies.len(), 2);
    for buddy in [&first, &second] {
        let snapshot = storage.application_mut(buddy).unwrap().snapshot();
        assert!(!snapshot.external_transmission_allowed);
        assert_eq!(snapshot.active_preset, connection.id);
    }
    assert_eq!(
        storage.chat_usage_settings(&first).unwrap().unwrap().model,
        "model-a"
    );
    assert_eq!(
        storage.chat_usage_settings(&second).unwrap().unwrap().model,
        "model-b"
    );
    // 未引用的伙伴既不推进版本也不获得许可。
    assert_eq!(storage.buddy_profile(&_third).unwrap(), before_third);
    assert!(
        !storage
            .application_mut(&_third)
            .unwrap()
            .snapshot()
            .external_transmission_allowed
    );
}

#[test]
fn binding_carries_the_selected_connection_version_and_keeps_the_old_binding_when_stale() {
    let root = directory();
    let mut storage = BuddyStorage::open(&root, 980, 10_000).unwrap();
    let first = storage.active_buddy_id().unwrap().to_owned();
    // 三种既有状态都必须在过期表单被拒绝后原样保留：引用另一条连接并持有许可、
    // 历史内联绑定、尚未配置模型。
    let current = storage
        .create_connection(1, config("Current", "https://current.example.com"))
        .unwrap()
        .connection;
    bind(
        &mut storage,
        &first,
        FIRST_PERSONA,
        &current.id,
        "model-a",
        &[],
        true,
        10_001,
    );
    let second = create_buddy(&mut storage, "second", "second persona", 10_002);
    let profile = storage.buddy_profile(&second).unwrap();
    storage
        .commit_configuration(
            &second,
            storage.registry_snapshot().unwrap().revision,
            profile.profile_revision(),
            "second persona",
            BuddyModelConfiguration::new(
                "https://inline.example.com/v1/chat/completions",
                "legacy-model",
                "legacy-preset",
            )
            .unwrap(),
            10_003,
        )
        .unwrap();
    let third = create_buddy(&mut storage, "third", "third persona", 10_004);
    let inline = storage.buddy_profile(&second).unwrap();
    let unbound = storage.buddy_profile(&third).unwrap();
    storage
        .switch_buddy(
            &first,
            storage.registry_snapshot().unwrap().revision,
            10_005,
        )
        .unwrap();

    // 表单打开后，尚未被引用的连接改址：只有连接版本推进，伙伴修订保持不变，
    // 伙伴上下文的栅栏因此拦不住旧表单。
    let selected = storage
        .create_connection(2, config("Selected", "https://selected.example.com"))
        .unwrap()
        .connection;
    let registry_bytes = read(&root, "buddies.v1");
    let buddies_revision = storage.registry_snapshot().unwrap().revision;
    let moved = storage
        .update_connection(
            3,
            buddies_revision,
            &selected.id,
            selected.version,
            config("Selected", "https://selected.example.com/v1"),
            false,
        )
        .unwrap();
    assert!(moved.destination_changed);
    assert!(moved.registry_publication.is_none());
    assert_eq!(moved.registry.revision, buddies_revision);
    assert_eq!(moved.connection.version, selected.version + 1);

    let usage = |model: &str| {
        BuddyModelConfiguration::for_connection(
            ConnectionId::new(selected.id.clone()).unwrap(),
            model,
            BTreeMap::new(),
        )
        .unwrap()
    };
    // 按选中时的旧版本提交（即使同时申请发送许可）、以及超前或为 0 的版本：
    // 一律不执行，档案字节、修订、既有绑定与许可全部不变。
    let fence = |version| UsageBindingFence {
        expected_buddies_revision: buddies_revision,
        expected_connection_version: version,
    };
    for version in [selected.version, 0, moved.connection.version + 1] {
        let error = storage
            .bind_chat_usage(
                &first,
                fence(version),
                usage("model-b"),
                FIRST_PERSONA,
                true,
                10_006,
            )
            .unwrap_err();
        assert_eq!(
            error.publication_state(),
            Some(BuddyPublicationState::NotPublished),
            "{version}"
        );
        assert!(matches!(
            rejected(error),
            BuddyStorageError::Catalog(ConnectionError::StaleConnection)
        ));
        assert_eq!(read(&root, "buddies.v1"), registry_bytes);
        assert_eq!(
            storage.registry_snapshot().unwrap().revision,
            buddies_revision
        );
        let snapshot = storage.application_mut(&first).unwrap().snapshot();
        assert_eq!(snapshot.active_preset, current.id);
        assert!(snapshot.external_transmission_allowed);
        assert_eq!(
            storage
                .chat_usage_settings(&first)
                .unwrap()
                .unwrap()
                .endpoint,
            "https://current.example.com/chat/completions"
        );
        assert_eq!(storage.buddy_profile(&second).unwrap(), inline);
        assert_eq!(storage.buddy_profile(&third).unwrap(), unbound);
    }

    // 已删除的连接按不存在报告，不冒充版本过期。
    let deleted = storage
        .create_connection(
            moved.catalog.revision,
            config("Later", "https://later.example.com"),
        )
        .unwrap()
        .connection;
    storage
        .delete_connection(moved.catalog.revision + 1, &deleted.id, deleted.version)
        .unwrap();
    let missing = storage
        .bind_chat_usage(
            &first,
            fence(deleted.version),
            BuddyModelConfiguration::for_connection(
                ConnectionId::new(deleted.id.clone()).unwrap(),
                "model-b",
                BTreeMap::new(),
            )
            .unwrap(),
            FIRST_PERSONA,
            false,
            10_007,
        )
        .unwrap_err();
    assert!(matches!(
        rejected(missing),
        BuddyStorageError::Catalog(ConnectionError::NotFound)
    ));
    assert_eq!(read(&root, "buddies.v1"), registry_bytes);

    // 重新选中（携带当前版本）后才能绑定，并解析到改址后的请求路径。
    let bound = storage
        .bind_chat_usage(
            &first,
            fence(moved.connection.version),
            usage("model-b"),
            FIRST_PERSONA,
            true,
            10_008,
        )
        .unwrap();
    assert_eq!(
        bound.usage.endpoint,
        "https://selected.example.com/v1/chat/completions"
    );
    assert!(bound.usage.allow_transmission);
    assert_ne!(read(&root, "buddies.v1"), registry_bytes);
    assert_eq!(storage.buddy_profile(&second).unwrap(), inline);
    assert_no_secrets(&root);

    // 重开后，按改址后的当前版本绑定仍然成立，旧版本依旧被拒绝。
    drop(storage);
    let mut storage = BuddyStorage::open(&root, 981, 20_000).unwrap();
    assert_eq!(
        storage
            .chat_usage_settings(&first)
            .unwrap()
            .unwrap()
            .endpoint,
        "https://selected.example.com/v1/chat/completions"
    );
    assert!(matches!(
        rejected(
            storage
                .bind_chat_usage(
                    &first,
                    UsageBindingFence {
                        expected_buddies_revision: storage.registry_snapshot().unwrap().revision,
                        expected_connection_version: selected.version,
                    },
                    usage("model-b"),
                    FIRST_PERSONA,
                    false,
                    20_001,
                )
                .unwrap_err()
        ),
        BuddyStorageError::Catalog(ConnectionError::StaleConnection)
    ));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn an_overlong_service_root_never_reaches_the_catalog() {
    let root = directory();
    let storage = BuddyStorage::open(&root, 970, 10_000).unwrap();
    // 根地址自身恰好仍在端点上限内，但追加聊天路径后不再是合法端点：构造即拒绝。
    let host = "https://api.example.com/";
    let at_limit = format!("{host}{}", "a".repeat(2_048 - host.len()));
    assert_eq!(at_limit.len(), 2_048);
    assert_eq!(
        ConnectionConfig::new(
            "Overlong",
            "openai-compatible",
            &at_limit,
            EndpointKind::ServiceRoot
        )
        .err(),
        Some(GatewayError::InvalidInput(
            "service root leaves no room for the chat path"
        ))
    );
    assert!(storage.connection_catalog().unwrap().connections.is_empty());
    assert!(!root.join("connections.v1").exists());
    drop(storage);
    std::fs::remove_dir_all(root).unwrap();
}

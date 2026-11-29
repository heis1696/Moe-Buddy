#![doc = include_str!("../README.md")]

mod agent;
mod agent_workflow;
pub mod animation;
mod diagnostics;
mod error;
mod hooks;
mod ingress;
mod preset;
mod session;
mod validation;

pub use agent::{
    AgentAccess, AgentBinding, AgentDelivery, AgentError, AgentLimits, AgentResult, AgentRuntime,
    AgentServices, AgentTask, ExternalInput, ModelFailure, ModelOutcome, OfflineInput,
    OfflineModel, PresentationEvent,
};
pub use agent_workflow::{AgentWorkflow, AgentWorkflowError};
pub use diagnostics::{
    BackgroundCode, CaptureSetting, CaptureStrategy, Category, CategorySet, ClockReading,
    DetailLevel, DiagnosticKind, DiagnosticsConfig, DiagnosticsError, DiagnosticsService,
    EmitOutcome, ErrorCode, EventCode, EventInput, Gap, HardBudgets, HealthSnapshot, KnownFailure,
    LOG_SCHEMA_VERSION, LogAccess, LogCursor, LogEmitter, LogEntry, LogFilter, MessageKey,
    OpaqueAlias, OperationState, PageDirection, QueryPage, Redaction, RetryHint, RunHandle,
    RunList, RunObservation, RunSummary, Severity, Source, StableDomain, Step, TransportState,
    ViewerGrant, ViewerSubject,
};
pub use error::GatewayError;
pub use hooks::{
    HookBinding, HookBindingConfig, HookContext, HookEvent, HookInvocation, HookLimits,
    HookPermissions, HookReceipt, HookReply, HookReplyRole, HookRuntime, HookTransportOutcome,
    UnverifiedPrompt,
};
pub use ingress::{
    CallerSubject, ChannelId, ChannelScope, CredentialId, HintIsolation, INGRESS_MAX_TEXT_CHARS,
    IngressAdmission, IngressLimits, IngressToken, RawIngressCall, ReplyTarget, RequestIsolation,
    TrustedIngress, TrustedRequest, UnsupportedFeature,
};
pub use moe_workflow_core::{
    MAX_WORKFLOW_STEPS, WorkflowDefinition, WorkflowError, WorkflowExecution, WorkflowOutcome,
    WorkflowProgress, WorkflowRun, WorkflowRuntime, WorkflowStatus, WorkflowStep,
    WorkflowStepProgress, WorkflowStepStatus,
};
pub use preset::{
    ConnectionConfig, CredentialRef, EndpointKind, ExtensionValue, PresetConfig, PresetId,
    PresetPurpose, PresetRegistry, PresetVersion, ResolvedPreset,
};
pub use session::{
    BatchAcknowledgement, BatchProgress, BatchTicket, EventId, EventRole, HostEventId,
    InteractionId, LifecycleReceipt, MaintenanceReport, ManagedFragmentSnapshot,
    ManagedFragmentSummary, ManagementCapability, ManagementPermissions, PurgeReceipt,
    RAW_SNAPSHOT_MAX_TOTAL_BYTES, RawDomainKey, RawHistoryGrant, RawImportReceipt, RawRetention,
    RawSnapshotDecode, RawSnapshotSweep, RawSnapshotV1, RecycleEmptyReport, Registration,
    RelatedEvent, RestoredRawFragment, RetentionZone, SessionAccess, SessionId, SessionLimits,
    SessionRuntime, SessionSnapshot, SessionTiming, StagedEvent, TerminalReceipt, TerminalState,
    UserEvent, UserEventKind,
};

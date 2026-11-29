//! One advertised tool schema for both the built-in assistant and MCP.
//! These schemas describe proposals. The shared service still validates every batch.
use serde_json::{Value, json};

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}
fn id() -> Value {
    json!({"type":"string","pattern":"^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$","maxLength":128})
}
fn context() -> Value {
    object(
        json!({"projectId":id(),"openGeneration":{"type":"integer","minimum":1,"maximum":9007199254740991u64},
        "graphVersion":{"type":"integer","minimum":1,"maximum":9007199254740991u64}}),
        &["projectId", "openGeneration", "graphVersion"],
    )
}
fn position() -> Value {
    object(
        json!({"x":{"type":"number","minimum":-1000000,"maximum":1000000},
        "y":{"type":"number","minimum":-1000000,"maximum":1000000}}),
        &["x", "y"],
    )
}
fn node_properties() -> Value {
    json!({"id":id(),"title":{"type":"string","maxLength":64},"position":position(),
        "width":{"type":"number","minimum":1,"maximum":100000},"height":{"type":"number","minimum":1,"maximum":100000},
        "metadata":object(json!({"content":{"type":"string","maxLength":200000},"fontSize":{"type":"integer","minimum":8,"maximum":96},
            "rule":{"type":"object","description":"Complete character-action rule; query list_node_types for fields and limits."}}),&[])})
}
fn patch() -> Value {
    let mut node = node_properties();
    node["type"] = json!({"type":"string","enum":["text","rule:character-action"]});
    let array = |items: Value| json!({"type":"array","maxItems":128,"items":items});
    object(
        json!({
            "addNodes":array(object(node,&["id","type","title","position","width","height"])),
            "updateNodes":array(object(node_properties(),&["id"])),
            "removeNodeIds":array(id()),
            "addConnections":array(object(json!({"id":id(),"fromNodeId":id(),"toNodeId":id()}),&["id","fromNodeId","toNodeId"])),
            "removeConnectionIds":array(id())
        }),
        &[],
    )
}

#[allow(dead_code)]
pub(crate) fn definitions() -> Vec<Value> {
    let read = object(
        json!({"context":{"anyOf":[context(),{"type":"null"}]},"batchId":id()}),
        &["context", "batchId"],
    );
    let edit = object(
        json!({"context":context(),"batchId":id(),"patch":patch()}),
        &["context", "batchId", "patch"],
    );
    [
        ("read_graph", "Read the current authorized graph through the editor synchronization fence. Media bytes are never returned.", read.clone(), true),
        ("list_node_types", "List supported node types, editable parameters and bounds. This does not authorize generation or media adoption.", read, true),
        ("validate_patch", "Validate one batch against the exact graph context without editing. Maximum 128 operations and 256 KiB per patch.", edit.clone(), true),
        ("edit_graph", "Propose one batch. Default is preview; explicit collaboration permission allows an undoable draft edit. No media content, generation or scripts. Use a fresh batchId without the host: prefix.", edit, false),
    ].into_iter().map(|(name,description,input_schema,read_only)|json!({"name":name,"description":description,"inputSchema":input_schema,
        "annotations":{"readOnlyHint":read_only,"destructiveHint":!read_only,"idempotentHint":false,"openWorldHint":false}})).collect()
}

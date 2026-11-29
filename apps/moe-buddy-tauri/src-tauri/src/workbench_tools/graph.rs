use crate::workbench::validate_project;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashSet;

/// patch 编码字节预算；入队保留前与服务裁决共用同一上限。
pub(crate) const PATCH_BYTES: usize = 256 * 1024;
/// 每批操作数预算；入队保留前与服务裁决共用同一上限。
pub(crate) const PATCH_OPERATIONS: usize = 128;
const OUTPUT_BYTES: usize = 128 * 1024;
#[derive(Debug, Serialize)]
pub(crate) struct ToolIssue {
    pub code: &'static str,
    pub path: String,
}
fn issue(code: &'static str, path: impl Into<String>) -> ToolIssue {
    ToolIssue {
        code,
        path: path.into(),
    }
}
fn project(text: &str) -> Result<Value, ToolIssue> {
    validate_project(text).map_err(|_| issue("invalid_project", "project"))?;
    serde_json::from_str(text).map_err(|_| issue("invalid_project", "project"))
}
pub(crate) fn read_graph(project_json: &str) -> Result<Value, ToolIssue> {
    let project = project(project_json)?;
    let nodes = project["nodes"].as_array().unwrap();
    let connections = project["connections"].as_array().unwrap();
    let mut remaining = 32_000usize;
    let mut truncated = false;
    let mut media_count = 0;
    let mut rule_count = 0;
    let mut summaries = Vec::with_capacity(nodes.len());
    for node in nodes {
        let kind = node["type"].as_str().unwrap();
        let metadata = &node["metadata"];
        let mut text = Value::Null;
        let mut media = Value::Null;
        let mut rule = Value::Null;
        match kind {
            "text" => {
                let content = metadata["content"].as_str().unwrap_or("");
                let length = content.encode_utf16().count();
                let limit = remaining.min(4000);
                let mut used = 0;
                let value: String = content
                    .chars()
                    .take_while(|character| {
                        let size = character.len_utf16();
                        if used + size > limit {
                            return false;
                        }
                        used += size;
                        true
                    })
                    .collect();
                remaining -= used;
                let cut = used < length;
                truncated |= cut;
                text = json!({"value": value, "length": length, "truncated": cut});
            }
            "image" | "video" => {
                media_count += 1;
                media = json!({"kind":kind,"mimeType":metadata["mimeType"],"width":metadata["naturalWidth"],"height":metadata["naturalHeight"],"bytes":metadata["bytes"]});
            }
            "rule:character-action" => {
                rule_count += 1;
                rule = metadata["rule"].clone();
            }
            _ => unreachable!(),
        }
        summaries.push(json!({"id":node["id"],"type":kind,"title":node["title"],"position":node["position"],"width":node["width"],"height":node["height"],"text":text,"media":media,"rule":rule}));
    }
    let mut result = json!({"nodes":summaries,"connections":connections,"counts":{"nodes":nodes.len(),"connections":connections.len(),"media":media_count,"rules":rule_count},"truncated":truncated});
    if serde_json::to_vec(&result).unwrap().len() > OUTPUT_BYTES {
        for node in result["nodes"].as_array_mut().unwrap().iter_mut().rev() {
            if let Some(text) = node["text"].as_object_mut()
                && !text["value"].as_str().unwrap().is_empty()
            {
                text.insert("value".into(), json!(""));
                text.insert("truncated".into(), json!(true));
                truncated = true;
            }
        }
        result["truncated"] = json!(truncated);
        if serde_json::to_vec(&result).unwrap().len() > OUTPUT_BYTES {
            return Err(issue("capacity_exceeded", "graph"));
        }
    }
    Ok(result)
}

fn parameter(
    path: &str,
    kind: &str,
    min: Option<f64>,
    max: Option<f64>,
    length: Option<usize>,
    values: &[&str],
) -> Value {
    json!({"path":path,"kind":kind,"minimum":min,"maximum":max,"maxLength":length,"values":values})
}
pub(crate) fn node_types() -> Vec<Value> {
    let common = vec![
        parameter("title", "string", None, None, Some(64), &[]),
        parameter(
            "position.x",
            "number",
            Some(-1000000.0),
            Some(1000000.0),
            None,
            &[],
        ),
        parameter(
            "position.y",
            "number",
            Some(-1000000.0),
            Some(1000000.0),
            None,
            &[],
        ),
        parameter("width", "number", Some(1.0), Some(100000.0), None, &[]),
        parameter("height", "number", Some(1.0), Some(100000.0), None, &[]),
    ];
    let mut text = common.clone();
    text.push(parameter(
        "metadata.content",
        "string",
        None,
        None,
        Some(200000),
        &[],
    ));
    text.push(parameter(
        "metadata.fontSize",
        "integer",
        Some(8.0),
        Some(96.0),
        None,
        &[],
    ));
    let mut rule = common.clone();
    for (path, kind, min, max) in [
        ("anchor.offsetX", "number", -100000.0, 100000.0),
        ("anchor.offsetY", "number", -100000.0, 100000.0),
        ("anchor.tolerancePx", "number", 0.0, 512.0),
        ("background.tolerance", "number", 0.0, 255.0),
        ("grid.columns", "integer", 1.0, 64.0),
        ("grid.rows", "integer", 1.0, 64.0),
        ("grid.phaseX", "number", -1.0, 1.0),
        ("grid.phaseY", "number", -1.0, 1.0),
        ("padding.top", "number", 0.0, 4096.0),
        ("padding.right", "number", 0.0, 4096.0),
        ("padding.bottom", "number", 0.0, 4096.0),
        ("padding.left", "number", 0.0, 4096.0),
        ("qc.minWidth", "integer", 1.0, 100000.0),
        ("qc.minHeight", "integer", 1.0, 100000.0),
        ("qc.maxWidth", "integer", 1.0, 100000.0),
        ("qc.maxHeight", "integer", 1.0, 100000.0),
    ] {
        rule.push(parameter(
            &format!("metadata.rule.{path}"),
            kind,
            Some(min),
            Some(max),
            None,
            &[],
        ));
    }
    for path in [
        "grid.enabled",
        "qc.anchor",
        "qc.background",
        "qc.grid",
        "qc.size",
    ] {
        rule.push(parameter(
            &format!("metadata.rule.{path}"),
            "boolean",
            None,
            None,
            None,
            &[],
        ));
    }
    rule.push(parameter(
        "metadata.rule.anchor.mode",
        "enum",
        None,
        None,
        None,
        &["feet", "center"],
    ));
    rule.push(parameter(
        "metadata.rule.background.mode",
        "enum",
        None,
        None,
        None,
        &["transparent", "solid"],
    ));
    rule.push(parameter(
        "metadata.rule.background.color",
        "string",
        None,
        None,
        Some(7),
        &[],
    ));
    vec![
        json!({"type":"text","label":"Text","canCreate":true,"editableFields":["title","position","width","height","metadata.content","metadata.fontSize"],"parameters":text,"acceptsConnections":true}),
        json!({"type":"rule:character-action","label":"Character action rule","canCreate":true,"editableFields":["title","position","width","height","metadata.rule"],"parameters":rule,"acceptsConnections":true}),
        json!({"type":"image","label":"Image","canCreate":false,"editableFields":["title","position","width","height"],"parameters":common,"acceptsConnections":true}),
        json!({"type":"video","label":"Video","canCreate":false,"editableFields":["title","position","width","height"],"parameters":common,"acceptsConnections":true}),
    ]
}
pub(crate) struct PatchCandidate {
    pub project_json: String,
    pub changed: bool,
}
fn keys(value: &Value, allowed: &[&str], path: &str) -> Result<(), ToolIssue> {
    let object = value
        .as_object()
        .ok_or_else(|| issue("invalid_patch", path))?;
    if object.keys().any(|key| !allowed.contains(&key.as_str())) {
        return Err(issue("invalid_patch", path));
    }
    Ok(())
}

pub(crate) fn apply_patch(project_json: &str, patch: &Value) -> Result<PatchCandidate, ToolIssue> {
    let mut candidate = project(project_json)?;
    if serde_json::to_vec(patch)
        .map_err(|_| issue("invalid_patch", "patch"))?
        .len()
        > PATCH_BYTES
    {
        return Err(issue("capacity_exceeded", "patch"));
    }
    let names = [
        "addNodes",
        "updateNodes",
        "removeNodeIds",
        "addConnections",
        "removeConnectionIds",
    ];
    keys(patch, &names, "patch")?;
    let empty = Vec::new();
    let mut lists = Vec::new();
    for name in names {
        lists.push(match patch.get(name) {
            Some(value) => value
                .as_array()
                .ok_or_else(|| issue("invalid_patch", format!("patch.{name}")))?,
            None => &empty,
        });
    }
    if lists.iter().map(|list| list.len()).sum::<usize>() > PATCH_OPERATIONS {
        return Err(issue("capacity_exceeded", "patch"));
    }
    let original = candidate.clone();
    let nodes = original["nodes"].as_array().unwrap();
    let connections = original["connections"].as_array().unwrap();
    let mut node_ops = HashSet::new();
    let mut connection_ops = HashSet::new();
    for (list_index, list) in lists.iter().enumerate() {
        for (index, entry) in list.iter().enumerate() {
            let path = format!("patch.{}[{index}]", names[list_index]);
            let id = if list_index == 2 || list_index == 4 {
                entry.as_str()
            } else {
                entry.get("id").and_then(Value::as_str)
            }
            .ok_or_else(|| issue("invalid_patch", &path))?;
            let (ops, originals) = if list_index <= 2 {
                (&mut node_ops, nodes)
            } else {
                (&mut connection_ops, connections)
            };
            if !ops.insert(id.to_owned()) {
                return Err(issue("invalid_patch", &path));
            }
            let exists = originals.iter().any(|item| item["id"] == id);
            if (list_index == 0 || list_index == 3) == exists {
                return Err(issue("invalid_patch", &path));
            }
            if list_index == 0 || list_index == 1 {
                let allowed = if list_index == 0 {
                    &[
                        "id", "type", "title", "position", "width", "height", "metadata",
                    ][..]
                } else {
                    &["id", "title", "position", "width", "height", "metadata"][..]
                };
                keys(entry, allowed, &path)?;
                let kind = if list_index == 0 {
                    entry["type"].as_str()
                } else {
                    originals
                        .iter()
                        .find(|node| node["id"] == id)
                        .and_then(|node| node["type"].as_str())
                };
                if list_index == 0 && !matches!(kind, Some("text" | "rule:character-action")) {
                    return Err(issue("invalid_patch", &path));
                }
                if let Some(metadata) = entry.get("metadata") {
                    let allowed = match kind {
                        Some("text") => &["content", "fontSize"][..],
                        Some("rule:character-action") => &["rule"][..],
                        _ => &[][..],
                    };
                    keys(metadata, allowed, &format!("{path}.metadata"))?;
                    if matches!(kind, Some("image" | "video")) {
                        return Err(issue("invalid_patch", &path));
                    }
                }
                if let Some(position) = entry.get("position") {
                    keys(position, &["x", "y"], &format!("{path}.position"))?;
                }
            } else if list_index == 3 {
                keys(entry, &["id", "fromNodeId", "toNodeId"], &path)?;
            }
        }
    }
    let removed: HashSet<&str> = lists[2].iter().filter_map(Value::as_str).collect();
    let removed_connections: HashSet<&str> = lists[4].iter().filter_map(Value::as_str).collect();
    if connections.iter().any(|connection| {
        removed_connections.contains(connection["id"].as_str().unwrap())
            && (removed.contains(connection["fromNodeId"].as_str().unwrap())
                || removed.contains(connection["toNodeId"].as_str().unwrap()))
    }) {
        return Err(issue("invalid_patch", "patch.removeConnectionIds"));
    }
    let target_nodes = candidate["nodes"].as_array_mut().unwrap();
    target_nodes.retain(|node| !removed.contains(node["id"].as_str().unwrap()));
    for update in lists[1] {
        let node = target_nodes
            .iter_mut()
            .find(|node| node["id"] == update["id"])
            .unwrap();
        for (key, value) in update.as_object().unwrap() {
            if key == "id" {
                continue;
            }
            if key == "metadata" {
                if node.get("metadata").is_none() {
                    node["metadata"] = json!({});
                }
                node["metadata"]
                    .as_object_mut()
                    .unwrap()
                    .extend(value.as_object().unwrap().clone());
            } else {
                node[key] = value.clone();
            }
        }
    }
    target_nodes.extend(lists[0].iter().cloned());
    let target_connections = candidate["connections"].as_array_mut().unwrap();
    target_connections.retain(|connection| {
        !removed_connections.contains(connection["id"].as_str().unwrap())
            && !removed.contains(connection["fromNodeId"].as_str().unwrap())
            && !removed.contains(connection["toNodeId"].as_str().unwrap())
    });
    target_connections.extend(lists[3].iter().cloned());
    let changed = candidate != original;
    let project_json =
        serde_json::to_string(&candidate).map_err(|_| issue("invalid_patch", "patch"))?;
    validate_project(&project_json).map_err(|_| issue("invalid_patch", "patch"))?;
    Ok(PatchCandidate {
        project_json,
        changed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        json!({"format":"moe-buddy-workbench-project","version":1,"name":"synthetic","viewport":{"x":0,"y":0,"k":1},"backgroundMode":"lines","nodes":[
            {"id":"a","type":"text","title":"A","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"old"}},
            {"id":"r","type":"rule:character-action","title":"R","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"rule":rule()}},
            {"id":"m","type":"image","title":"M","position":{"x":0,"y":0},"width":10,"height":10,"metadata":{"content":"data:image/png;base64,iVBORw0KGgo=","naturalWidth":1,"naturalHeight":1,"bytes":8,"mimeType":"image/png"}}
        ],"connections":[{"id":"c","fromNodeId":"a","toNodeId":"r"}]})
    }
    fn rule() -> Value {
        json!({"anchor":{"mode":"feet","offsetX":0,"offsetY":0,"tolerancePx":4},"background":{"mode":"transparent","color":"#ffffff","tolerance":12},"grid":{"enabled":true,"columns":4,"rows":4,"phaseX":0,"phaseY":0},"padding":{"top":1,"right":1,"bottom":1,"left":1},"qc":{"anchor":true,"background":true,"grid":true,"size":true,"minWidth":1,"minHeight":1,"maxWidth":10,"maxHeight":10}})
    }

    #[test]
    fn batch_and_atomic_failure() {
        let input = fixture().to_string();
        let mut next_rule = rule();
        next_rule["grid"]["columns"] = json!(8);
        let patch = json!({"updateNodes":[{"id":"a","metadata":{"content":"new","fontSize":16}},{"id":"r","metadata":{"rule":next_rule}}]});
        let output = apply_patch(&input, &patch).unwrap();
        assert!(output.changed);
        let candidate: Value = serde_json::from_str(&output.project_json).unwrap();
        assert_eq!(candidate["nodes"][0]["metadata"]["content"], "new");
        assert_eq!(
            candidate["nodes"][1]["metadata"]["rule"]["grid"]["columns"],
            8
        );
        assert!(apply_patch(&input, &json!({"updateNodes":[{"id":"a","title":"changed"},{"id":"r","metadata":{"rule":{}}}]})).is_err());
        assert_eq!(serde_json::from_str::<Value>(&input).unwrap(), fixture());
        assert!(!apply_patch(&input, &json!({})).unwrap().changed);
    }
    #[test]
    fn rejects_media_conflicts_unknown_and_capacity() {
        let input = fixture().to_string();
        let mut new_media = fixture()["nodes"][2].clone();
        new_media["id"] = json!("new-media");
        for patch in [
            json!({"updateNodes":[{"id":"m","metadata":{"content":"x"}}]}),
            json!({"addNodes":[new_media]}),
            json!({"updateNodes":[{"id":"a"},{"id":"a"}]}),
            json!({"removeNodeIds":["a"],"updateNodes":[{"id":"a"}]}),
            json!({"updateNodes":[{"id":"a","unknown":1}]}),
            json!({"unknown":1}),
            json!({"removeNodeIds":vec!["a";129]}),
            json!({"updateNodes":[{"id":"a","metadata":{"content":"x".repeat(262144)}}]}),
        ] {
            assert!(apply_patch(&input, &patch).is_err());
        }
        assert!(
            apply_patch(
                &input,
                &json!({"removeNodeIds":["a"],"removeConnectionIds":["c"]})
            )
            .is_err()
        );
    }
    #[test]
    fn removal_and_unicode_summary() {
        let mut input = fixture();
        input["nodes"][0]["metadata"]["content"] =
            json!(format!("{}{}", "x".repeat(3999), '\u{1f600}'));
        let summary = read_graph(&input.to_string()).unwrap();
        assert_eq!(summary["nodes"][0]["text"]["length"], 4001);
        assert_eq!(
            summary["nodes"][0]["text"]["value"].as_str().unwrap().len(),
            3999
        );
        assert_eq!(summary["nodes"][0]["text"]["truncated"], true);
        assert!(summary.to_string().find("data:image").is_none());
        let output = apply_patch(&input.to_string(), &json!({"removeNodeIds":["a"]})).unwrap();
        let value: Value = serde_json::from_str(&output.project_json).unwrap();
        assert_eq!(value["connections"].as_array().unwrap().len(), 0);
        assert_eq!(node_types().len(), 4);
    }
    #[test]
    fn total_text_budget_and_node_capacity() {
        let mut input = fixture();
        input["connections"] = json!([]);
        input["nodes"] = Value::Array((0..9).map(|index| json!({"id":format!("n{index}"),"type":"text","title":"","position":{"x":0,"y":0},"width":1,"height":1,"metadata":{"content":"a".repeat(4000)}})).collect());
        let summary = read_graph(&input.to_string()).unwrap();
        assert_eq!(summary["nodes"][8]["text"]["value"], "");
        assert!(summary.to_string().len() <= OUTPUT_BYTES);
        input["nodes"] = Value::Array((0..32).map(|index| json!({"id":format!("n{index}"),"type":"text","title":"","position":{"x":0,"y":0},"width":1,"height":1,"metadata":{"content":"\u{0001}".repeat(4000)}})).collect());
        let escaped = read_graph(&input.to_string()).unwrap();
        assert!(serde_json::to_vec(&escaped).unwrap().len() <= OUTPUT_BYTES);
        assert_eq!(escaped["truncated"], true);
        let nodes = (0..128).map(|index| json!({"id":format!("n{index}"),"type":"text","title":"","position":{"x":0,"y":0},"width":1,"height":1})).collect::<Vec<_>>();
        input["nodes"] = json!(nodes);
        assert!(apply_patch(&input.to_string(), &json!({"addNodes":[{"id":"extra","type":"text","title":"","position":{"x":0,"y":0},"width":1,"height":1}]})).is_err());
    }
}

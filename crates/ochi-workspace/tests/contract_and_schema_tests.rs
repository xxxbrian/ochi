mod common;

use common::TestResult;
use ochi_protocol::i18n::ErrorCode;
use ochi_protocol::tools::{
    ToolResource, WORKSPACE_CONTRACT_REVISION, WORKSPACE_PROTOCOL_VERSION, WorkspaceMode,
};
use ochi_workspace::{
    SchemaRegistry, ToolArgumentCode, bot_definitions, check_bridge_contract, compute_definitions,
    contract_sha256, embedded_contract, intrinsic_definitions, tool_resources,
};
use serde_json::{Value, json};

fn valid_health_payload(mode: &str, caps: &[String]) -> Value {
    json!({
        "status": "ok",
        "protocol": WORKSPACE_PROTOCOL_VERSION,
        "revision": WORKSPACE_CONTRACT_REVISION,
        "contract_sha256": contract_sha256(),
        "mode": mode,
        "capabilities": caps,
    })
}

#[test]
fn embedded_contract_matches_protocol_constants() -> TestResult {
    let contract = embedded_contract()?;
    assert_eq!(contract.protocol, WORKSPACE_PROTOCOL_VERSION);
    assert_eq!(contract.revision, WORKSPACE_CONTRACT_REVISION);
    let sha = contract_sha256();
    assert_eq!(sha.len(), 64);
    assert!(sha.bytes().all(|b| b.is_ascii_hexdigit()));
    assert_ne!(contract.capabilities.len(), 0);
    assert!(contract.modes.contains(&WorkspaceMode::Control));
    assert!(contract.modes.contains(&WorkspaceMode::Workspace));
    assert!(contract.modes.contains(&WorkspaceMode::Compute));
    Ok(())
}

#[test]
fn check_bridge_contract_validates_modes_and_rejects_mismatches() -> TestResult {
    let contract = embedded_contract()?;
    let ok_ws = serde_json::to_vec(&valid_health_payload("workspace", &contract.capabilities))?;
    let parsed_ws = check_bridge_contract(&ok_ws, WorkspaceMode::Workspace)?;
    assert_eq!(parsed_ws.mode, WorkspaceMode::Workspace);

    let ok_ctl = serde_json::to_vec(&valid_health_payload("control", &contract.capabilities))?;
    let parsed_ctl = check_bridge_contract(&ok_ctl, WorkspaceMode::Control)?;
    assert_eq!(parsed_ctl.mode, WorkspaceMode::Control);

    let ok_cmp = serde_json::to_vec(&valid_health_payload("compute", &contract.capabilities))?;
    let parsed_cmp = check_bridge_contract(&ok_cmp, WorkspaceMode::Compute)?;
    assert_eq!(parsed_cmp.mode, WorkspaceMode::Compute);

    let wrong_mode = check_bridge_contract(&ok_cmp, WorkspaceMode::Workspace);
    assert!(wrong_mode.as_ref().is_err_and(
        |e| e.is_contract_mismatch() && e.error_code() == ErrorCode::WorkspaceContractChanged
    ));

    let bad_rev = serde_json::to_vec(&json!({
        "status": "ok",
        "protocol": WORKSPACE_PROTOCOL_VERSION,
        "revision": WORKSPACE_CONTRACT_REVISION + 1,
        "contract_sha256": contract_sha256(),
        "mode": "workspace",
        "capabilities": contract.capabilities,
    }))?;
    let rev_err = check_bridge_contract(&bad_rev, WorkspaceMode::Workspace);
    assert!(rev_err.as_ref().is_err_and(
        |e| e.is_contract_mismatch() && e.error_code() == ErrorCode::WorkspaceContractChanged
    ));

    let bad_sha = serde_json::to_vec(&json!({
        "status": "ok",
        "protocol": WORKSPACE_PROTOCOL_VERSION,
        "revision": WORKSPACE_CONTRACT_REVISION,
        "contract_sha256": "0000",
        "mode": "workspace",
        "capabilities": contract.capabilities,
    }))?;
    assert!(
        check_bridge_contract(&bad_sha, WorkspaceMode::Workspace)
            .is_err_and(|e| e.is_contract_mismatch())
    );

    let mut trimmed_caps = contract.capabilities;
    trimmed_caps.pop();
    let missing_cap = serde_json::to_vec(&valid_health_payload("workspace", &trimmed_caps))?;
    assert!(
        check_bridge_contract(&missing_cap, WorkspaceMode::Workspace)
            .is_err_and(|e| e.is_contract_mismatch())
    );

    let bad_json = check_bridge_contract(b"{not json", WorkspaceMode::Workspace);
    assert!(bad_json.is_err_and(|e| e.is_contract_mismatch()));
    Ok(())
}

#[test]
fn tool_catalog_filters_and_redacts_internal_metadata() -> TestResult {
    let defs = intrinsic_definitions()?;
    assert_ne!(defs.len(), 0);

    let serialized = serde_json::to_string(&defs)?;
    assert!(!serialized.contains("execution"));

    let exec_def = defs
        .iter()
        .find(|d| d.name == "exec")
        .ok_or("missing intrinsic exec definition")?;
    assert!(exec_def.to_metadata().is_some());
    assert!(tool_resources("browser_click").contains(&ToolResource::Desktop));

    let compute_defs = compute_definitions(&defs);
    let compute_names: Vec<&str> = compute_defs.iter().map(|d| d.name.as_str()).collect();
    assert!(compute_names.contains(&"exec"));
    assert!(compute_names.contains(&"job"));
    assert!(compute_names.contains(&"files_read"));
    assert!(compute_names.contains(&"files_write"));
    assert!(compute_names.contains(&"web_fetch"));
    assert!(!compute_names.contains(&"browser_click"));
    assert!(!compute_names.contains(&"computer_screenshot"));

    let bot_defs = bot_definitions(&defs);
    let bot_exec = bot_defs
        .iter()
        .find(|d| d.name == "exec")
        .ok_or("missing bot exec definition")?;
    assert!(
        bot_exec
            .description
            .contains("Bot's dedicated persistent Computer")
    );
    assert_eq!(
        bot_exec.parameters["properties"]["environment"]["enum"],
        json!(["desktop"])
    );
    assert_eq!(
        bot_exec.parameters["properties"]["environment"]["default"],
        json!("desktop")
    );

    Ok(())
}

#[test]
fn builtin_schemas_compile_and_arguments_are_validated_strictly() -> TestResult {
    let registry = SchemaRegistry::new();
    for def in intrinsic_definitions()? {
        registry.compile(&def.parameters)?;
    }

    let schema = json!({
        "type": "object",
        "properties": {
            "step": {"type": "number", "multipleOf": 0.1},
            "label": {"type": "string", "maxLength": 3}
        },
        "required": ["step"],
        "additionalProperties": false
    });
    // 0.3 is a multiple of 0.1 in decimal, and the emoji pair is two characters.
    registry.validate_arguments(
        "demo",
        &schema,
        r#"{"step": 0.3, "label": "👋🏽"}"#.as_bytes(),
    )?;

    for raw in [
        r#"{"step": 0.3, "step": 0.4}"#,
        r#"{"step": 0.35}"#,
        r#"{"step": 1e500}"#,
        r#"{"label": "a"}"#,
        r"[0.3]",
        r#"{"step": 0.3} {}"#,
        // Beyond serde_json's recursion limit.
        &format!("{{\"step\": {}{}}}", "[".repeat(200), "]".repeat(200)),
    ] {
        let refused = registry.validate_arguments("demo", &schema, raw.as_bytes());
        assert!(
            refused
                .is_err_and(|e| e.code == ToolArgumentCode::InvalidArguments && e.tool == "demo"),
            "{raw}"
        );
    }

    // 0.3 is not a multiple of 0.2.
    let step = json!({"type": "object", "properties": {"v": {"multipleOf": 0.2}}});
    assert!(
        registry
            .validate_arguments("demo", &step, br#"{"v": 0.3}"#)
            .is_err()
    );

    // Error paths are what the model reads to correct itself.
    let tags = json!({"type": "object", "properties": {"tags": {"items": {"type": "string"}}}});
    let refused = registry.validate_arguments("demo", &tags, br#"{"tags": [1]}"#);
    assert!(refused.is_err_and(|e| e.path == "$.tags[0]"));
    Ok(())
}

#[test]
fn schemas_support_full_json_schema_offline_and_fail_closed() -> TestResult {
    let registry = SchemaRegistry::new();
    let schema = json!({
        "type": "object",
        "patternProperties": {"^env_[A-Z]+$": {"type": "string"}},
        "additionalProperties": false
    });
    registry.validate_arguments("mcp__svc__run", &schema, br#"{"env_FOO": "bar"}"#)?;
    assert!(
        registry
            .validate_arguments("mcp__svc__run", &schema, br#"{"other": "bar"}"#)
            .is_err()
    );

    // Offline compilation refuses remote $ref fetches.
    let remote_ref = json!({"$ref": "https://example.com/remote.json"});
    assert!(registry.compile(&remote_ref).is_err());
    Ok(())
}

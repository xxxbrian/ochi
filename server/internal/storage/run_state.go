package storage

import (
	"encoding/json"
	"github.com/jackc/pgx/v5"
	"ochi/server/internal/runtime"
)

const runColumns = `r.id::text,r.session_id::text,r.status,COALESCE(r.error,''),r.error_code,r.seq,r.updated_at,
 r.items,r.model_id,r.model_name,r.effort,r.usage,r.waiting_input,r.artifacts,r.resource,r.computer_granted,r.created_at,
 r.origin,COALESCE(r.origin_id::text,''),r.origin_name,COALESCE(r.sender_id::text,''),r.hops,r.background,r.attempt,r.base_seq IS NOT NULL,r.decisions`

// appendDecisionSQL records the parked wait of runs r, answered with the text parameter answer,
// as a settled decision. SET expressions read the row before the update clears waiting_input.
func appendDecisionSQL(answer string) string {
	return `r.decisions||jsonb_build_array((CASE WHEN jsonb_typeof(r.waiting_input)='object' THEN r.waiting_input ELSE '{}'::jsonb END)||jsonb_build_object(
 'answer',` + answer + `::text,'at',now(),'outcome',CASE r.waiting_input->>'kind'
 WHEN 'approval' THEN CASE WHEN ` + answer + `::text='approve' THEN 'approved' ELSE 'denied' END
 WHEN 'computer_permission' THEN CASE ` + answer + `::text WHEN 'allow_once' THEN 'allowed_once' WHEN 'allow_session' THEN 'allowed_chat' ELSE 'denied' END
 WHEN 'uncertain' THEN CASE WHEN ` + answer + `::text='verified' THEN 'continued' ELSE 'stopped' END
 ELSE 'answered' END))`
}

// runEndSQL is how run r ended for a reader: "expired" when its parked wait expired, otherwise its
// status. The lifecycle status stays cancelled; only the recorded decision says it expired.
const runEndSQL = `CASE WHEN r.status='cancelled' AND r.decisions->-1->>'outcome'='expired' THEN 'expired' ELSE r.status END`

// messageDecisionsSQL projects a run's settled decisions onto its assistant row.
const messageDecisionsSQL = `CASE WHEN m.role='assistant' THEN COALESCE(r.decisions,'[]'::jsonb) ELSE '[]'::jsonb END`
const messageProcessSQL = `m.role='assistant' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.items) item WHERE item->>'kind'<>'text' OR item->>'phase'<>'final')`
const messagePublicSQL = `COALESCE(r.error,''),COALESCE(r.error_code,''),CASE WHEN m.role='assistant' AND r.status IN ('completed','failed','cancelled','interrupted') THEN jsonb_path_query_array(r.items,'$[*] ? (@.kind == "text")') ELSE '[]'::jsonb END`
const messageOriginSQL = `COALESCE(r.origin,''),COALESCE(r.origin_id::text,''),COALESCE(r.origin_name,''),COALESCE(r.sender_id::text,''),COALESCE(r.background,false),
 COALESCE((SELECT a.id::text FROM assistants a WHERE a.id=r.bot_suggestion AND a.archived_at IS NULL),''),
 COALESCE((SELECT a.name FROM assistants a WHERE a.id=r.bot_suggestion AND a.archived_at IS NULL),'')`
const foregroundRunOrder = `CASE WHEN holds_thread AND status IN ('running','waiting_user','waiting_resource','cancelling') THEN 0
 WHEN status='queued' THEN 1 ELSE 2 END,created_at DESC,id DESC`

// Like countedSteps, count tool steps regardless of status, excluding request_*
// and computer_queue. An explicit outcome overrides output; without one, only
// a parsed top-level executed:false suppresses the step.
// Use JSON to preserve numbers outside JSONB's range. Normalize Unicode escapes
// PostgreSQL cannot decode without changing the "executed" key or its boolean value.
const itemStepCountSQL = `(SELECT count(*) FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.items) = 'array' THEN r.items ELSE '[]'::jsonb END) AS item
 CROSS JOIN LATERAL (SELECT item->'step' AS step) AS tool
 WHERE item->>'kind' = 'tool' AND jsonb_typeof(step) = 'object'
 AND COALESCE(step->>'name','') !~ '^(request_|computer_queue$)'
 AND CASE
   WHEN COALESCE(step->>'outcome','') <> '' THEN step->>'outcome' <> 'not_executed'
   WHEN strpos(step->>'output','"executed"') > 0 AND (step->>'output') IS JSON OBJECT
     THEN (regexp_replace(step->>'output', '\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})', '\\uFFFD', 'g')::json->'executed')::text IS DISTINCT FROM 'false'
   ELSE true
 END)`
const itemHasReasoningSQL = `COALESCE(jsonb_array_length(jsonb_path_query_array(r.items,'$[*] ? (@.kind == "reasoning")'))>0,false)`

func marshalItems(items []runtime.Item) ([]byte, error) {
	if items == nil {
		return []byte("[]"), nil
	}
	return json.Marshal(items)
}
func scanRun(row pgx.Row) (runtime.Snapshot, error) {
	var snapshot runtime.Snapshot
	var items, usage, waiting, artifacts, decisions []byte
	err := row.Scan(&snapshot.RunID, &snapshot.SessionID, &snapshot.Status, &snapshot.Error, &snapshot.ErrorCode, &snapshot.Seq, &snapshot.UpdatedAt, &items, &snapshot.ModelID, &snapshot.ModelName, &snapshot.Effort, &usage, &waiting, &artifacts, &snapshot.Resource, &snapshot.ComputerGranted, &snapshot.CreatedAt, &snapshot.Origin, &snapshot.OriginID, &snapshot.OriginName, &snapshot.SenderID, &snapshot.Hops, &snapshot.Background, &snapshot.Attempt, &snapshot.Durable, &decisions)
	if err != nil {
		return snapshot, err
	}
	for _, value := range []struct {
		data []byte
		into any
	}{{items, &snapshot.Items}, {usage, &snapshot.Usage}, {waiting, &snapshot.WaitingInput}, {artifacts, &snapshot.Artifacts}, {decisions, &snapshot.Decisions}} {
		if len(value.data) > 0 {
			if err = json.Unmarshal(value.data, value.into); err != nil {
				return runtime.Snapshot{}, err
			}
		}
	}
	return runtime.ReconcileTerminal(snapshot), nil
}

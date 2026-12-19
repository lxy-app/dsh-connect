package protocol

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestConnectorRequestSchemaKeepsSupportedMethods(t *testing.T) {
	method := readSchemaNode(t, "commands.schema.json", "$defs", "ConnectorRequest", "properties", "method")
	requireSchemaEnum(t, method, "pair.updateGrants", "interaction.audience")
}

func TestMobileSchemaSupportsEffectiveWorkspaceScopes(t *testing.T) {
	sessionScopes := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileSessionView", "properties", "scopes", "items")
	requireSchemaEnum(t, sessionScopes, "read", "prompt", "approve", "cancel")
	workspaceScopes := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileWorkspaceSummary", "properties", "scopes", "items")
	requireSchemaEnum(t, workspaceScopes, "read", "prompt", "approve", "cancel")
}

func TestModelCatalogSchemaSupportsNewSessionDrafts(t *testing.T) {
	params := readSchemaNode(t, "commands.schema.json", "$defs", "SessionModelCatalogParams")
	required, ok := params["required"].([]any)
	if !ok || len(required) != 1 || required[0] != "workspaceId" {
		t.Fatalf("model catalog params must require only workspaceId: %+v", params["required"])
	}
	response := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileModelCatalogResponse")
	responseRequired, ok := response["required"].([]any)
	if !ok {
		t.Fatalf("model catalog response has no required list: %+v", response)
	}
	for _, field := range responseRequired {
		if field == "sessionId" {
			t.Fatalf("new-session response must allow an omitted sessionId: %+v", responseRequired)
		}
	}
	projectionKind := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileModelCatalogResponse", "properties", "projectionKind")
	requireSchemaEnum(t, projectionKind, "sequenced", "migration-required", "new-session")
}

func TestSessionPresetSchemaKeepsUnknownDistinctFromStandard(t *testing.T) {
	method := readSchemaNode(t, "commands.schema.json", "$defs", "Command", "properties", "method")
	requireSchemaEnum(t, method, "session.preset.get")
	params := readSchemaNode(t, "commands.schema.json", "$defs", "SessionPresetGetParams")
	required, ok := params["required"].([]any)
	if !ok || len(required) != 2 || required[0] != "sessionId" || required[1] != "workspaceId" {
		t.Fatalf("preset params must require sessionId and workspaceId: %+v", params["required"])
	}
	response := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileSessionPresetResponse")
	status := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileSessionPresetResponse", "properties", "status")
	requireSchemaEnum(t, status, "ready", "unknown")
	preset := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileSessionPresetResponse", "properties", "agentPreset")
	requireSchemaEnum(t, preset, "standard", "cordis")
	for _, field := range response["required"].([]any) {
		if field == "agentPreset" {
			t.Fatal("unknown preset responses must be able to omit agentPreset")
		}
	}
}

func TestMobileExpertDisplayIsOptionalAndStrict(t *testing.T) {
	message := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessage")
	for _, field := range message["required"].([]any) {
		if field == "expert" {
			t.Fatal("legacy transcript messages must be able to omit expert display metadata")
		}
	}
	expert := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileExpertDisplay")
	requireSchemaProperties(t, expert, "command", "displayName", "status")
	if expert["additionalProperties"] != false {
		t.Fatal("expert display metadata must reject extra fields")
	}
	requireSchemaEnum(t, readSchemaNode(t, "mobile.schema.json", "$defs", "MobileExpertDisplay", "properties", "status"),
		"ready", "updated", "unavailable")
}

func TestMobileGeneratedExpertSchemasKeepStrictV1Contract(t *testing.T) {
	method := readSchemaNode(t, "commands.schema.json", "$defs", "Command", "properties", "method")
	requireSchemaEnum(t, method, "expert.generated.list", "session.generated-expert.prompt")
	ref := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileGeneratedExpertRef")
	requireSchemaProperties(t, ref, "name", "revision")
	if ref["additionalProperties"] != false {
		t.Fatal("generated expert selection must reject extra fields")
	}
	expert := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileGeneratedExpert")
	requireSchemaProperties(t, expert, "name", "displayName", "description", "profession", "revision", "command")
	if expert["additionalProperties"] != false {
		t.Fatal("generated expert metadata must reject extra fields")
	}
	list := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileGeneratedExpertListResponse")
	requireSchemaProperties(t, list, "experts", "unavailableCount")
	if list["additionalProperties"] != false {
		t.Fatal("generated expert directory must reject extra fields")
	}
	prompt := readSchemaNode(t, "mobile.schema.json", "$defs", "MobilePromptRequest")
	for _, field := range prompt["required"].([]any) {
		if field == "expert" {
			t.Fatal("ordinary prompts must be able to omit expert")
		}
	}
	transcript := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileTranscriptResponse")
	for _, field := range transcript["required"].([]any) {
		if field == "expertRejected" {
			t.Fatal("ephemeral rejection metadata must be optional")
		}
	}
}

func TestMessageFeedbackSchemasKeepStrictV1Contract(t *testing.T) {
	method := readSchemaNode(t, "commands.schema.json", "$defs", "Command", "properties", "method")
	requireSchemaEnum(t, method, "session.feedback.list", "session.feedback.put", "session.feedback.delete")
	for _, name := range []string{"SessionFeedbackListParams", "SessionFeedbackPutParams", "SessionFeedbackDeleteParams"} {
		params := readSchemaNode(t, "commands.schema.json", "$defs", name)
		if params["additionalProperties"] != false {
			t.Fatalf("%s must reject unknown command params", name)
		}
	}

	item := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessageFeedback")
	if item["additionalProperties"] != false {
		t.Fatal("feedback item must reject extra fields")
	}
	requireSchemaProperties(t, item, "messageId", "rating", "note", "category", "version", "createdAt", "updatedAt")
	requireSchemaEnum(t, readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessageFeedback", "properties", "category"),
		"task-result", "instruction-following", "product-interaction", "service-stability", "resource-cost", "security-privacy-permission", "other")
	for _, field := range []string{"createdAt", "updatedAt"} {
		property := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessageFeedback", "properties", field)
		if property["type"] != "integer" {
			t.Fatalf("feedback %s must be integer milliseconds: %+v", field, property)
		}
	}
	put := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessageFeedbackPutRequest")
	requireSchemaProperties(t, put, "requestId", "rating", "category", "note", "ifVersion")
	deleteRequest := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessageFeedbackDeleteRequest")
	requireSchemaProperties(t, deleteRequest, "requestId", "ifVersion")
	for name, body := range map[string]map[string]any{"put": put, "delete": deleteRequest} {
		if body["additionalProperties"] != false {
			t.Fatalf("%s feedback body must reject extra fields", name)
		}
	}
	messageIDMarker := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessage", "properties", "idPersistent")
	if messageIDMarker["type"] != "boolean" {
		t.Fatalf("idPersistent must be boolean: %+v", messageIDMarker)
	}
	message := readSchemaNode(t, "mobile.schema.json", "$defs", "MobileMessage")
	for _, field := range message["required"].([]any) {
		if field == "idPersistent" {
			t.Fatal("legacy synthetic message ids must be able to omit idPersistent")
		}
	}
}

func TestMessageFeedbackOpenAPIRoutesRequirePrompt(t *testing.T) {
	raw, err := os.ReadFile("../../../protocol/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec struct {
		Paths map[string]map[string]yaml.Node `yaml:"paths"`
	}
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("parse OpenAPI: %v", err)
	}
	operations := map[string]map[string]string{
		"/v1/mobile/sessions/{sessionId}/feedback": {"get": "listMobileMessageFeedback"},
		"/v1/mobile/sessions/{sessionId}/messages/{messageId}/feedback": {
			"put": "putMobileMessageFeedback", "delete": "deleteMobileMessageFeedback",
		},
	}
	for path, methods := range operations {
		for method, expectedID := range methods {
			node, ok := spec.Paths[path][method]
			if !ok {
				t.Fatalf("missing feedback operation %s %s", method, path)
			}
			var operation struct {
				OperationID string `yaml:"operationId"`
				Description string `yaml:"description"`
			}
			if err := node.Decode(&operation); err != nil || operation.OperationID != expectedID {
				t.Fatalf("invalid feedback operation %s %s: %+v, %v", method, path, operation, err)
			}
			if !strings.Contains(operation.Description, "`prompt`") {
				t.Fatalf("feedback operation %s does not declare prompt scope", expectedID)
			}
		}
	}
}

func requireSchemaProperties(t *testing.T, node map[string]any, names ...string) {
	t.Helper()
	properties, ok := node["properties"].(map[string]any)
	if !ok || len(properties) != len(names) {
		t.Fatalf("schema properties=%v; want exactly %v", properties, names)
	}
	for _, name := range names {
		if _, ok := properties[name]; !ok {
			t.Fatalf("schema properties lack %q: %v", name, properties)
		}
	}
}

func readSchemaNode(t *testing.T, name string, path ...string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile("../../../protocol/schemas/v1/" + name)
	if err != nil {
		t.Fatalf("read schema %s: %v", name, err)
	}
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		t.Fatalf("decode schema %s: %v", name, err)
	}
	current := root
	for _, segment := range path {
		next, ok := current[segment].(map[string]any)
		if !ok {
			t.Fatalf("schema %s missing object path segment %q", name, segment)
		}
		current = next
	}
	return current
}

func requireSchemaEnum(t *testing.T, node map[string]any, values ...string) {
	t.Helper()
	raw, ok := node["enum"].([]any)
	if !ok {
		t.Fatalf("schema node has no enum: %+v", node)
	}
	actual := make(map[string]bool, len(raw))
	for _, value := range raw {
		text, ok := value.(string)
		if ok {
			actual[text] = true
		}
	}
	for _, value := range values {
		if !actual[value] {
			t.Fatalf("schema enum lacks %q: %+v", value, raw)
		}
	}
}

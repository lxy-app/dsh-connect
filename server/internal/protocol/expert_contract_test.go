package protocol

import (
	"os"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

func TestExpertSchemasAreStrictAndSupportExplicitClear(t *testing.T) {
	commandMethod := readSchemaNode(t, "commands.schema.json", "$defs", "Command", "properties", "method")
	requireSchemaEnum(t, commandMethod, MethodExpertLocalList, MethodSessionExpertGet, MethodSessionExpertPrompt)
	reverseMethod := readSchemaNode(t, "commands.schema.json", "$defs", "ConnectorRequest", "properties", "method")
	requireSchemaEnum(t, reverseMethod, ConnectorMethodExpertSubmissionCreate, ConnectorMethodExpertCatalogList, ConnectorMethodExpertCatalogGet)
	requireSchemaEnum(t, readSchemaNode(t, "errors.schema.json"), CodeExpertVersionConflict, CodeExpertDependencyUnsupported, CodeUnsupportedContent, CodeOutcomeUnknown)

	manifest := readSchemaNode(t, "expert.schema.json", "$defs", "ExpertManifest")
	requireSchemaProperties(t, manifest, "manifestVersion", "expertId", "version", "title", "roleLabel", "summary", "scenarios", "behavior", "instructions", "roleText", "compilerVersion", "requiredSkills", "requiredMcp", "allowedMcp", "minDshVersion")
	for _, field := range manifest["required"].([]any) {
		if field == "behavior" || field == "instructions" {
			t.Fatalf("compiler-specific field %v must be conditional, not globally required", field)
		}
	}
	if manifest["additionalProperties"] != false {
		t.Fatal("manifest must reject unknown fields, including sha256")
	}
	for _, field := range []string{"requiredSkills", "requiredMcp", "allowedMcp"} {
		property := readSchemaNode(t, "expert.schema.json", "$defs", "ExpertManifest", "properties", field)
		if property["maxItems"] != float64(0) {
			t.Fatalf("%s must be empty in M1: %+v", field, property)
		}
	}
	if behavior := readSchemaNode(t, "expert.schema.json", "$defs", "ExpertBehavior"); behavior["additionalProperties"] != false {
		t.Fatal("behavior must reject unknown fields")
	}
	for _, name := range []string{
		"ExpertRef", "ExpertRelease", "AdminExpertSubmissionListResponse", "AdminExpertApproveRequest",
		"AdminExpertRejectRequest", "AdminExpertWithdrawRequest", "ExpertSubmissionCreateParams",
		"ExpertCatalogListParams", "ExpertCatalogGetParams", "ExpertCatalogItem", "ExpertCatalogListResult",
		"ExpertLocalListParams", "SessionExpertGetParams", "ExpertTextContentPart", "SessionExpertPromptParams",
		"SessionExpertPromptResult", "MobileExpertSummary", "MobileExpertListResponse", "SessionExpertRef",
		"MobileSessionExpertResponse", "MobileExpertPromptRequest",
	} {
		definition := readSchemaNode(t, "expert.schema.json", "$defs", name)
		if definition["additionalProperties"] != false {
			t.Errorf("%s must set additionalProperties=false", name)
		}
	}
	release := readSchemaNode(t, "expert.schema.json", "$defs", "ExpertRelease")
	requireSchemaProperties(t, release, "releaseId", "expertId", "version", "sha256", "status", "revision", "manifestJson", "createdAt", "updatedAt", "submittedByDeviceId", "submissionRequestId", "reviewedBy", "reviewedAt", "reviewReason", "withdrawnBy", "withdrawnAt", "withdrawReason")
	prompt := readSchemaNode(t, "expert.schema.json", "$defs", "MobileExpertPromptRequest")
	requireSchemaProperties(t, prompt, "requestId", "deviceId", "workspaceId", "expertSelection", "clearExpert", "text", "timeoutMs")
	params := readSchemaNode(t, "expert.schema.json", "$defs", "SessionExpertPromptParams", "properties", "content")
	if params["maxItems"] != float64(1) || params["minItems"] != float64(1) {
		t.Fatalf("expert prompt must contain exactly one text part: %+v", params)
	}
	state := readSchemaNode(t, "expert.schema.json", "$defs", "MobileSessionExpertResponse")
	requireSchemaProperties(t, state, "sessionId", "workspaceId", "status", "current", "pending", "currentClear", "pendingClear", "error")
	requireSchemaEnum(t, readSchemaNode(t, "expert.schema.json", "$defs", "MobileSessionExpertResponse", "properties", "status"), "ready", "unknown")

	// Keep the conditional clearing semantics explicit in the contract file.
	raw, err := os.ReadFile("../../../protocol/schemas/v1/expert.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, fragment := range []string{
		`"expertSelection": {"type": "null"}`,
		`"required": ["clearExpert"]`,
		`"properties": {"clearExpert": {"const": true}}`,
		`"properties": {"clearExpert": {"const": false}}`,
		`"not": {"required": ["current", "currentClear"]}`,
		`"not": {"required": ["pending", "pendingClear"]}`,
		`"compilerVersion": {"const": "dsh-connect-role-v1"}`,
		`"compilerVersion": {"const": "dsh-connect-role-v2"}`,
		`"required": ["behavior"]`,
		`"required": ["instructions"]`,
		`"not": {"required": ["behavior"]}`,
		`"not": {"required": ["instructions"]}`,
	} {
		if !strings.Contains(string(raw), fragment) {
			t.Errorf("expert schema lacks clear-state constraint %s", fragment)
		}
	}
}

type expertOpenAPISpec struct {
	Paths map[string]map[string]yaml.Node `yaml:"paths"`
}

type expertOperation struct {
	OperationID string `yaml:"operationId"`
	Description string `yaml:"description"`
	Deprecated  bool   `yaml:"deprecated"`
	RequestBody *struct {
		Content map[string]struct {
			Schema struct {
				Ref string `yaml:"$ref"`
			} `yaml:"schema"`
		} `yaml:"content"`
	} `yaml:"requestBody"`
	Responses map[string]struct {
		Content map[string]struct {
			Schema struct {
				Ref string `yaml:"$ref"`
			} `yaml:"schema"`
		} `yaml:"content"`
	} `yaml:"responses"`
}

func TestExpertOpenAPIAndAsyncAPIContracts(t *testing.T) {
	raw, err := os.ReadFile("../../../protocol/openapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	var spec expertOpenAPISpec
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("parse OpenAPI: %v", err)
	}
	expected := map[string]map[string]string{
		"/v1/admin/experts/submissions":                     {"get": "listAdminExpertSubmissions"},
		"/v1/admin/experts/submissions/{releaseId}":         {"get": "getAdminExpertSubmission"},
		"/v1/admin/experts/submissions/{releaseId}/approve": {"post": "approveAdminExpertSubmission"},
		"/v1/admin/experts/submissions/{releaseId}/reject":  {"post": "rejectAdminExpertSubmission"},
		"/v1/admin/experts/versions/{releaseId}/withdraw":   {"post": "withdrawAdminExpertVersion"},
		"/v1/mobile/devices/{deviceId}/experts":             {"get": "listMobileDeviceExperts"},
		"/v1/mobile/sessions/{sessionId}/expert":            {"get": "getMobileSessionExpert"},
		"/v1/mobile/sessions/{sessionId}/expert/prompt":     {"post": "promptMobileSessionExpert"},
	}
	ids := map[string]bool{}
	for path, methods := range expected {
		for method, id := range methods {
			operation := requireExpertOperation(t, spec, path, method)
			if operation.OperationID != id {
				t.Fatalf("operation %s %s=%q; want %s", method, path, operation.OperationID, id)
			}
			if ids[id] {
				t.Fatalf("duplicate operationId %s", id)
			}
			ids[id] = true
			description := strings.ToLower(operation.Description)
			if strings.HasPrefix(path, "/v1/admin/") {
				if !strings.Contains(description, "owner") || !strings.Contains(description, "admin") {
					t.Errorf("%s must declare Admin roles", id)
				}
				if method == "get" && !strings.Contains(description, "auditor") {
					t.Errorf("%s must allow auditor reads", id)
				}
			}
			if (method == "post" && strings.Contains(path, "/expert")) || path == "/v1/mobile/devices/{deviceId}/experts" || strings.HasSuffix(path, "/expert/prompt") {
				if !operation.Deprecated || !strings.Contains(description, "method_not_supported") {
					t.Errorf("%s must declare retired Expert behavior", id)
				}
				if _, ok := operation.Responses["502"]; !ok {
					t.Errorf("%s must declare method_not_supported response", id)
				}
			}
			if strings.HasPrefix(path, "/v1/mobile/") {
				scope := "`read`"
				if method == "post" {
					scope = "`prompt`"
				}
				if !strings.Contains(operation.Description, scope) {
					t.Errorf("%s must declare %s", id, scope)
				}
			}
		}
	}
	if _, exists := spec.Paths["/v1/admin/experts/submissions"]["post"]; exists {
		t.Fatal("Admin expert creation must not exist; creation is desktop-only")
	}
	prompt := requireExpertOperation(t, spec, "/v1/mobile/sessions/{sessionId}/expert/prompt", "post")
	if got := prompt.RequestBody.Content["application/json"].Schema.Ref; got != "schemas/v1/expert.schema.json#/$defs/MobileExpertPromptRequest" {
		t.Fatalf("Mobile expert prompt request ref=%q", got)
	}
	if got := prompt.Responses["200"].Content["application/json"].Schema.Ref; got != "schemas/v1/expert.schema.json#/$defs/SessionExpertPromptResult" {
		t.Fatalf("Mobile expert prompt response ref=%q", got)
	}

	async, err := os.ReadFile("../../../protocol/asyncapi.yaml")
	if err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{
		MethodExpertLocalList, MethodSessionExpertGet, MethodSessionExpertPrompt,
		ConnectorMethodExpertSubmissionCreate, ConnectorMethodExpertCatalogList, ConnectorMethodExpertCatalogGet,
		"clearExpert:true",
	} {
		if !strings.Contains(string(async), method) {
			t.Errorf("AsyncAPI does not describe %s", method)
		}
	}
}

func requireExpertOperation(t *testing.T, spec expertOpenAPISpec, path, method string) expertOperation {
	t.Helper()
	node, ok := spec.Paths[path][method]
	if !ok {
		t.Fatalf("missing operation %s %s", method, path)
	}
	var operation expertOperation
	if err := node.Decode(&operation); err != nil {
		t.Fatal(err)
	}
	return operation
}

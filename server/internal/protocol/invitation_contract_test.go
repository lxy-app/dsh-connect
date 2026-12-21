package protocol

import (
	"os"
	"strings"
	"testing"

	"gopkg.in/yaml.v3"
)

type invitationOpenAPISpec struct {
	Paths    map[string]map[string]yaml.Node `yaml:"paths"`
	Security []map[string][]string           `yaml:"security"`
}

type invitationOperationSpec struct {
	OperationID string `yaml:"operationId"`
	Description string `yaml:"description"`
	Security    yaml.Node
	Parameters  []struct {
		Name     string `yaml:"name"`
		In       string `yaml:"in"`
		Required bool   `yaml:"required"`
		Schema   struct {
			Type      string `yaml:"type"`
			MinLength int    `yaml:"minLength"`
			MaxLength int    `yaml:"maxLength"`
		} `yaml:"schema"`
	} `yaml:"parameters"`
	RequestBody *struct {
		Required bool `yaml:"required"`
		Content  map[string]struct {
			Schema struct {
				Ref string `yaml:"$ref"`
			} `yaml:"schema"`
		} `yaml:"content"`
	} `yaml:"requestBody"`
	Responses map[string]struct {
		Description string `yaml:"description"`
		Content     map[string]struct {
			Schema struct {
				Ref string `yaml:"$ref"`
			} `yaml:"schema"`
		} `yaml:"content"`
	} `yaml:"responses"`
}

func TestInvitationOpenAPIRoutesSecurityAndResponses(t *testing.T) {
	spec := readInvitationOpenAPI(t)
	if len(spec.Security) != 1 {
		t.Fatalf("global security=%v; want one inherited bearer requirement", spec.Security)
	}
	if _, ok := spec.Security[0]["bootstrapBearer"]; !ok {
		t.Fatalf("global security=%v; want bootstrapBearer", spec.Security)
	}

	const invitationSchema = "schemas/v1/invitation.schema.json#/$defs/"
	operations := []struct {
		path         string
		method       string
		operationID  string
		admin        bool
		requestRef   string
		responseRefs map[string]string
		statuses     []string
	}{
		{
			path: "/v1/admin/invitations", method: "get", operationID: "listAdminInvitations", admin: true,
			responseRefs: map[string]string{"200": invitationSchema + "AdminInvitationListResponse"},
			statuses:     []string{"200", "401", "403", "500"},
		},
		{
			path: "/v1/admin/invitations", method: "post", operationID: "createAdminInvitation", admin: true,
			requestRef:   invitationSchema + "AdminCreateInvitationRequest",
			responseRefs: map[string]string{"201": invitationSchema + "AdminCreateInvitationResponse"},
			statuses:     []string{"201", "400", "401", "403", "413", "500"},
		},
		{
			path: "/v1/admin/invitations/{invitationId}/revoke", method: "post", operationID: "revokeAdminInvitation", admin: true,
			responseRefs: map[string]string{"200": invitationSchema + "AdminInvitation"},
			statuses:     []string{"200", "400", "401", "403", "404", "409", "500"},
		},
		{
			path: "/v1/invitations/validate", method: "post", operationID: "validateInvitation",
			requestRef:   invitationSchema + "InvitationValidateRequest",
			responseRefs: map[string]string{"200": invitationSchema + "InvitationValidateResponse"},
			statuses:     []string{"200", "400", "409", "413", "429", "500"},
		},
		{
			path: "/v1/invitations/email-verifications", method: "post", operationID: "createInvitationEmailVerification",
			requestRef:   invitationSchema + "InvitationEmailVerificationCreateRequest",
			responseRefs: map[string]string{"201": invitationSchema + "InvitationEmailVerificationResponse"},
			statuses:     []string{"201", "400", "409", "413", "429", "500", "503"},
		},
		{
			path: "/v1/invitations/email-verifications/{verificationId}/confirm", method: "post", operationID: "confirmInvitationEmailVerification",
			requestRef:   invitationSchema + "InvitationEmailVerificationConfirmRequest",
			responseRefs: map[string]string{"200": invitationSchema + "InvitationEmailVerificationConfirmResponse"},
			statuses:     []string{"200", "400", "409", "413", "429", "500"},
		},
		{
			path: "/v1/invitations/activate", method: "post", operationID: "activateInvitation",
			requestRef: invitationSchema + "InvitationActivateRequest",
			responseRefs: map[string]string{
				"200": "schemas/v1/admin.schema.json#/$defs/AdminLoginResponse",
				"201": "schemas/v1/admin.schema.json#/$defs/AdminLoginResponse",
			},
			statuses: []string{"200", "201", "400", "403", "409", "413", "429", "500"},
		},
	}

	operationIDs := make(map[string]bool)
	for _, expected := range operations {
		operation := requireInvitationOperation(t, spec, expected.path, expected.method)
		if operation.OperationID != expected.operationID {
			t.Errorf("%s %s operationId=%q; want %q", expected.method, expected.path, operation.OperationID, expected.operationID)
		}
		if operationIDs[operation.OperationID] {
			t.Errorf("duplicate invitation operationId %q", operation.OperationID)
		}
		operationIDs[operation.OperationID] = true

		if expected.admin {
			if operation.Security.Kind != yaml.SequenceNode || len(operation.Security.Content) != 2 {
				t.Errorf("%s must explicitly allow bootstrap and Web Admin credentials", expected.operationID)
			} else {
				var requirements []map[string][]string
				if err := operation.Security.Decode(&requirements); err != nil {
					t.Fatalf("decode %s security: %v", expected.operationID, err)
				}
				if _, ok := requirements[0]["bootstrapBearer"]; !ok {
					t.Errorf("%s must allow bootstrapBearer", expected.operationID)
				}
				if _, ok := requirements[1]["adminBearer"]; !ok {
					t.Errorf("%s must allow adminBearer", expected.operationID)
				}
			}
			description := strings.ToLower(operation.Description)
			if !strings.Contains(description, "owner") || !strings.Contains(description, "admin") {
				t.Errorf("%s must declare owner/admin RBAC: %q", expected.operationID, operation.Description)
			}
			if expected.method == "get" && !strings.Contains(description, "auditor") {
				t.Errorf("%s must allow auditor reads", expected.operationID)
			}
		} else if operation.Security.Kind != yaml.SequenceNode || len(operation.Security.Content) != 0 {
			t.Errorf("%s must explicitly set security: []", expected.operationID)
		}

		if expected.requestRef == "" {
			if operation.RequestBody != nil {
				t.Errorf("%s must not declare a request body", expected.operationID)
			}
		} else {
			if operation.RequestBody == nil || !operation.RequestBody.Required {
				t.Fatalf("%s must require a JSON request body", expected.operationID)
			}
			if got := operation.RequestBody.Content["application/json"].Schema.Ref; got != expected.requestRef {
				t.Errorf("%s request schema=%q; want %q", expected.operationID, got, expected.requestRef)
			}
		}
		if len(operation.Responses) != len(expected.statuses) {
			t.Errorf("%s response statuses=%v; want exactly %v", expected.operationID, invitationResponseStatuses(operation), expected.statuses)
		}
		for _, status := range expected.statuses {
			if _, ok := operation.Responses[status]; !ok {
				t.Errorf("%s lacks HTTP %s response", expected.operationID, status)
			}
		}
		for status, wantRef := range expected.responseRefs {
			response, ok := operation.Responses[status]
			if !ok {
				t.Errorf("%s lacks success response %s", expected.operationID, status)
				continue
			}
			if got := response.Content["application/json"].Schema.Ref; got != wantRef {
				t.Errorf("%s HTTP %s schema=%q; want %q", expected.operationID, status, got, wantRef)
			}
		}
	}

	revoke := requireInvitationOperation(t, spec, "/v1/admin/invitations/{invitationId}/revoke", "post")
	requireInvitationPathParameter(t, revoke, "invitationId")
	confirm := requireInvitationOperation(t, spec, "/v1/invitations/email-verifications/{verificationId}/confirm", "post")
	requireInvitationPathParameter(t, confirm, "verificationId")

	activation := requireInvitationOperation(t, spec, "/v1/invitations/activate", "post")
	description := strings.ToLower(activation.Description)
	for _, fragment := range []string{"active member", "never", "device", "workspace", "scope", "201", "200", "requestid"} {
		if !strings.Contains(description, fragment) {
			t.Errorf("activation description must contain %q: %q", fragment, activation.Description)
		}
	}
}

func TestInvitationSchemasMatchServerDTOsAndProtectSecrets(t *testing.T) {
	shapes := []struct {
		name       string
		properties []string
		required   []string
	}{
		{name: "AdminCreateInvitationRequest", properties: []string{"expiresInHours", "internalNote"}},
		{name: "AdminInvitationUser", properties: []string{"id", "email", "displayName"}, required: []string{"id", "email", "displayName"}},
		{
			name: "AdminInvitation",
			properties: []string{
				"invitationId", "codeSuffix", "status", "createdBy", "internalNote", "createdAt", "expiresAt",
				"redeemedAt", "redeemedBy", "revokedBy", "revokedAt",
			},
			required: []string{"invitationId", "codeSuffix", "status", "createdBy", "createdAt", "expiresAt"},
		},
		{name: "AdminCreateInvitationResponse", properties: []string{"invitation", "code"}, required: []string{"invitation", "code"}},
		{name: "AdminInvitationListResponse", properties: []string{"invitations"}, required: []string{"invitations"}},
		{name: "InvitationValidateRequest", properties: []string{"code"}, required: []string{"code"}},
		{name: "InvitationValidateResponse", properties: []string{"invitationId", "expiresAt"}, required: []string{"invitationId", "expiresAt"}},
		{name: "InvitationEmailVerificationCreateRequest", properties: []string{"invitationId", "email"}, required: []string{"invitationId", "email"}},
		{
			name:       "InvitationEmailVerificationResponse",
			properties: []string{"verificationId", "email", "expiresAt", "resendAfterSeconds"},
			required:   []string{"verificationId", "email", "expiresAt", "resendAfterSeconds"},
		},
		{name: "InvitationEmailVerificationConfirmRequest", properties: []string{"code"}, required: []string{"code"}},
		{
			name:       "InvitationEmailVerificationConfirmResponse",
			properties: []string{"invitationId", "email", "activationToken", "expiresAt"},
			required:   []string{"invitationId", "email", "activationToken", "expiresAt"},
		},
		{
			name: "InvitationActivateRequest",
			properties: []string{
				"requestId", "verificationId", "activationToken", "displayName", "password", "acceptedTerms", "acceptedPrivacy",
			},
			required: []string{"requestId", "verificationId", "activationToken", "displayName", "password", "acceptedTerms", "acceptedPrivacy"},
		},
	}
	for _, shape := range shapes {
		definition := readSchemaNode(t, "invitation.schema.json", "$defs", shape.name)
		requireSchemaProperties(t, definition, shape.properties...)
		if definition["additionalProperties"] != false {
			t.Errorf("%s must reject unknown properties", shape.name)
		}
		required := make(map[string]bool)
		if raw, ok := definition["required"].([]any); ok {
			for _, value := range raw {
				required[value.(string)] = true
			}
		}
		if len(required) != len(shape.required) {
			t.Errorf("%s required=%v; want exactly %v", shape.name, required, shape.required)
		}
		for _, field := range shape.required {
			if !required[field] {
				t.Errorf("%s must require %s", shape.name, field)
			}
		}
		for field := range definition["properties"].(map[string]any) {
			for _, forbidden := range []string{"codeHash", "passwordHash", "tokenHash", "activationTokenHash", "verificationCodeHash"} {
				if field == forbidden {
					t.Errorf("%s unexpectedly exposes %s", shape.name, field)
				}
			}
		}
	}

	for _, name := range []string{"AdminInvitation", "AdminInvitationUser", "AdminInvitationListResponse"} {
		properties := readSchemaNode(t, "invitation.schema.json", "$defs", name)["properties"].(map[string]any)
		for _, forbidden := range []string{"code", "codeHash", "hash", "token", "tokenHash", "activationToken", "password", "passwordHash"} {
			if _, exists := properties[forbidden]; exists {
				t.Errorf("%s unexpectedly exposes %s", name, forbidden)
			}
		}
	}
	for _, forbidden := range []string{"code", "codeHash", "activationToken", "password", "passwordHash"} {
		properties := readSchemaNode(t, "invitation.schema.json", "$defs", "InvitationEmailVerificationResponse")["properties"].(map[string]any)
		if _, exists := properties[forbidden]; exists {
			t.Errorf("email verification creation response unexpectedly exposes %s", forbidden)
		}
	}

	requireSchemaRef(t, "AdminCreateInvitationResponse", "invitation", "#/$defs/AdminInvitation")
	requireSchemaRef(t, "AdminCreateInvitationResponse", "code", "#/$defs/InvitationCode")
	requireSchemaRef(t, "AdminInvitation", "redeemedBy", "#/$defs/AdminInvitationUser")
	requireSchemaRef(t, "InvitationValidateRequest", "code", "#/$defs/InvitationCodeInput")
	listItems := readSchemaNode(t, "invitation.schema.json", "$defs", "AdminInvitationListResponse", "properties", "invitations", "items")
	if listItems["$ref"] != "#/$defs/AdminInvitation" {
		t.Fatalf("invitation list items ref=%v", listItems["$ref"])
	}

	if readSchemaNode(t, "invitation.schema.json", "$defs", "InvitationCode")["readOnly"] != true {
		t.Fatal("created invitation code must be readOnly")
	}
	if readSchemaNode(t, "invitation.schema.json", "$defs", "InvitationCodeInput")["writeOnly"] != true {
		t.Fatal("submitted invitation code must be writeOnly")
	}
	writeOnlyFields := []struct {
		definition string
		field      string
	}{
		{definition: "InvitationEmailVerificationConfirmRequest", field: "code"},
		{definition: "InvitationActivateRequest", field: "activationToken"},
		{definition: "InvitationActivateRequest", field: "password"},
	}
	if readSchemaNode(t, "invitation.schema.json", "$defs", "InvitationEmailVerificationConfirmResponse", "properties", "activationToken")["readOnly"] != true {
		t.Error("email confirmation activationToken must be readOnly")
	}
	for _, check := range writeOnlyFields {
		property := readSchemaNode(t, "invitation.schema.json", "$defs", check.definition, "properties", check.field)
		if property["writeOnly"] != true {
			t.Errorf("%s.%s must be writeOnly", check.definition, check.field)
		}
	}

	create := readSchemaNode(t, "invitation.schema.json", "$defs", "AdminCreateInvitationRequest", "properties", "expiresInHours")
	if create["minimum"] != float64(1) || create["maximum"] != float64(720) || create["default"] != float64(168) {
		t.Errorf("expiresInHours must default to 168 and allow 1..720: %+v", create)
	}
	status := readSchemaNode(t, "invitation.schema.json", "$defs", "AdminInvitation", "properties", "status")
	requireSchemaEnum(t, status, "active", "redeemed", "expired", "revoked")
	activation := readSchemaNode(t, "invitation.schema.json", "$defs", "InvitationActivateRequest")
	password := readSchemaNode(t, "invitation.schema.json", "$defs", "InvitationActivateRequest", "properties", "password")
	if password["maxLength"] != float64(72) {
		t.Errorf("activation password must declare the 72-byte bcrypt contract: %+v", password)
	}
	for _, field := range []string{"acceptedTerms", "acceptedPrivacy"} {
		property := activation["properties"].(map[string]any)[field].(map[string]any)
		if property["const"] != true {
			t.Errorf("activation %s must be const true", field)
		}
	}
}

func TestInvitationErrorCodesKeepHTTPStatusMapping(t *testing.T) {
	expectedStatus := map[string]string{
		CodeInvitationInvalid:              "400",
		CodeInvitationUsed:                 "409",
		CodeInvitationExpired:              "409",
		CodeInvitationRevoked:              "409",
		CodeInvitationVerificationInvalid:  "400",
		CodeInvitationVerificationExpired:  "409",
		CodeInvitationVerificationAttempts: "429",
		CodeInvitationActivationInvalid:    "409",
		CodeInvitationActivationConflict:   "409",
		CodeInvitationEmailUnavailable:     "503",
		CodeInvitationEmailFailed:          "503",
	}
	errorSchema := readSchemaNode(t, "errors.schema.json")
	for code := range expectedStatus {
		requireSchemaEnum(t, errorSchema, code)
	}

	spec := readInvitationOpenAPI(t)
	seen := make(map[string]bool)
	for path, operations := range spec.Paths {
		if !strings.Contains(path, "invitation") {
			continue
		}
		for _, node := range operations {
			var operation invitationOperationSpec
			if err := node.Decode(&operation); err != nil {
				t.Fatalf("decode invitation operation at %s: %v", path, err)
			}
			for status, response := range operation.Responses {
				for code, wantStatus := range expectedStatus {
					if !strings.Contains(response.Description, "`"+code+"`") {
						continue
					}
					if status != wantStatus {
						t.Errorf("%s documents %s under HTTP %s; want %s", path, code, status, wantStatus)
					} else {
						seen[code] = true
					}
				}
			}
		}
	}
	for code := range expectedStatus {
		if !seen[code] {
			t.Errorf("OpenAPI does not document %s at its mapped HTTP status", code)
		}
	}
}

func readInvitationOpenAPI(t *testing.T) invitationOpenAPISpec {
	t.Helper()
	raw, err := os.ReadFile("../../../protocol/openapi.yaml")
	if err != nil {
		t.Fatalf("read OpenAPI: %v", err)
	}
	var spec invitationOpenAPISpec
	if err := yaml.Unmarshal(raw, &spec); err != nil {
		t.Fatalf("parse OpenAPI: %v", err)
	}
	return spec
}

func requireInvitationOperation(t *testing.T, spec invitationOpenAPISpec, path, method string) invitationOperationSpec {
	t.Helper()
	node, ok := spec.Paths[path][method]
	if !ok {
		t.Fatalf("missing invitation operation %s %s", method, path)
	}
	var operation invitationOperationSpec
	if err := node.Decode(&operation); err != nil {
		t.Fatalf("decode invitation operation %s %s: %v", method, path, err)
	}
	return operation
}

func requireInvitationPathParameter(t *testing.T, operation invitationOperationSpec, name string) {
	t.Helper()
	for _, parameter := range operation.Parameters {
		if parameter.Name != name {
			continue
		}
		if parameter.In != "path" || !parameter.Required || parameter.Schema.Type != "string" || parameter.Schema.MinLength != 1 || parameter.Schema.MaxLength != 128 {
			t.Fatalf("%s path parameter must be a required string of length 1..128: %+v", name, parameter)
		}
		return
	}
	t.Fatalf("missing required path parameter %s", name)
}

func invitationResponseStatuses(operation invitationOperationSpec) []string {
	statuses := make([]string, 0, len(operation.Responses))
	for status := range operation.Responses {
		statuses = append(statuses, status)
	}
	return statuses
}

func requireSchemaRef(t *testing.T, definition, property, want string) {
	t.Helper()
	node := readSchemaNode(t, "invitation.schema.json", "$defs", definition, "properties", property)
	if node["$ref"] != want {
		t.Fatalf("%s.%s ref=%v; want %s", definition, property, node["$ref"], want)
	}
}

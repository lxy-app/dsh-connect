package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
	"github.com/deepseek/dsh-connect/server/internal/store"
)

func expertManifestForServerTest(t *testing.T, expertID, version string) string {
	t.Helper()
	behavior := protocol.ExpertBehavior{
		Identity: "你是研发专家", Objectives: "发现风险", Workflow: "先检查证据",
		OutputFormat: "按严重度列出", Guardrails: "不执行命令", Clarification: "缺少证据时提问",
	}
	roleText := "You are 研发助手.\n\n## Identity\n" + behavior.Identity +
		"\n\n## Objectives\n" + behavior.Objectives +
		"\n\n## Workflow\n" + behavior.Workflow +
		"\n\n## Output format\n" + behavior.OutputFormat +
		"\n\n## Guardrails\n" + behavior.Guardrails +
		"\n\n## Clarification\n" + behavior.Clarification
	raw, err := json.Marshal(protocol.ExpertManifest{
		ManifestVersion: 1, ExpertID: expertID, Version: version,
		Title: "研发专家", RoleLabel: "研发助手", Summary: "分析研发任务",
		Scenarios: []string{"代码审查"}, Behavior: &behavior,
		RoleText: roleText, CompilerVersion: "dsh-connect-role-v1",
		RequiredSkills: []any{}, RequiredMcp: []any{}, AllowedMcp: []any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func createExpertUser(t *testing.T, environment *adminEnvironment, ownerToken, email, role string) (string, string) {
	t.Helper()
	status, body := testRequest(t, http.MethodPost, environment.http.URL+"/v1/admin/users", ownerToken, map[string]any{
		"email": email, "displayName": email, "password": "expert-password", "role": role,
	})
	if status != http.StatusCreated {
		t.Fatalf("create %s status=%d body=%s", role, status, body)
	}
	token, userID := environment.login(t, email, "expert-password")
	return token, userID
}

func expertReverseRequest(t *testing.T, connector pairedConnector, requestID, method string, params any) connectorRequestResult {
	t.Helper()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	writeTestFrame(t, connector.connection, protocol.ConnectorRequest{
		V: protocol.Version, Type: protocol.TypeRequest, RequestID: requestID, Method: method, Params: raw,
	})
	return readTestFrame[connectorRequestResult](t, connector.connection)
}

func TestLegacyExpertWritesRetiredAndHistoricalRead(t *testing.T) {
	environment := newAdminEnvironment(t)
	connector := pairConnector(t, environment.testEnvironment)
	ownerToken, _ := environment.login(t, testOwnerEmail, testOwnerPassword)
	adminToken, _ := createExpertUser(t, environment, ownerToken, "expert-admin@example.com", store.RoleAdmin)
	auditorToken, _ := createExpertUser(t, environment, ownerToken, "expert-auditor@example.com", store.RoleAuditor)
	memberToken, _ := createExpertUser(t, environment, ownerToken, "expert-member@example.com", store.RoleMember)
	raw := expertManifestForServerTest(t, "exp_retired", "v1")
	for _, params := range []any{
		protocol.ExpertSubmissionCreateParams{SubmissionRequestID: "retired_submission", ManifestJSON: raw},
		map[string]any{"submissionRequestId": "retired_submission", "manifestJson": raw, "deviceId": "dev_spoof"},
	} {
		frame := expertReverseRequest(t, connector, "retired_reverse", protocol.ConnectorMethodExpertSubmissionCreate, params)
		if frame.Type != protocol.TypeError || frame.Error.Code != protocol.CodeMethodNotSupported {
			t.Fatalf("legacy create=%+v", frame)
		}
	}
	// An authenticated legacy request cannot create a release. Seed historical data
	// directly to check that retirement never breaks its read-only routes.
	release, err := environment.server.store.CreateExpertRelease(context.Background(), store.ExpertReleaseInput{
		ReleaseID: "rel_historical", ManifestJSON: raw, SubmittedByDeviceID: connector.deviceID,
		SubmissionRequestID: "historical_submission", CreatedAt: nowUTC(),
	})
	if err != nil {
		t.Fatal(err)
	}
	// Even a paired, authenticated desktop must not read the global catalog
	// or historical manifest through the retired reverse RPC methods.
	for _, tc := range []struct {
		method string
		params any
	}{
		{protocol.ConnectorMethodExpertCatalogList, map[string]any{}},
		{protocol.ConnectorMethodExpertCatalogList, map[string]any{"unexpected": true}},
		{protocol.ConnectorMethodExpertCatalogGet, protocol.ExpertCatalogGetParams{ReleaseID: release.ReleaseID}},
		{protocol.ConnectorMethodExpertCatalogGet, map[string]any{"releaseId": "not_a_valid_id"}},
	} {
		frame := expertReverseRequest(t, connector, "retired_catalog", tc.method, tc.params)
		if frame.Type != protocol.TypeError || frame.Error.Code != protocol.CodeMethodNotSupported {
			t.Fatalf("legacy catalog method=%s frame=%+v", tc.method, frame)
		}
	}
	for _, token := range []string{ownerToken, adminToken, auditorToken} {
		status, body := testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/experts/submissions", token, nil)
		if status != http.StatusOK || !strings.Contains(string(body), release.ReleaseID) {
			t.Fatalf("historical list status=%d body=%s", status, body)
		}
		status, body = testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/experts/submissions/"+release.ReleaseID, token, nil)
		if status != http.StatusOK || !strings.Contains(string(body), release.ReleaseID) {
			t.Fatalf("historical detail status=%d body=%s", status, body)
		}
	}
	status, body := testRequest(t, http.MethodGet, environment.http.URL+"/v1/admin/experts/submissions", memberToken, nil)
	assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)
	for _, endpoint := range []string{
		"/v1/admin/experts/submissions/" + release.ReleaseID + "/approve",
		"/v1/admin/experts/submissions/" + release.ReleaseID + "/reject",
		"/v1/admin/experts/versions/" + release.ReleaseID + "/withdraw",
	} {
		for _, token := range []string{ownerToken, adminToken} {
			status, body = testRequest(t, http.MethodPost, environment.http.URL+endpoint, token, map[string]any{"expectedRevision": 1, "reason": "retired"})
			assertErrorResponse(t, status, body, http.StatusBadGateway, protocol.CodeMethodNotSupported)
		}
		status, body = testRequest(t, http.MethodPost, environment.http.URL+endpoint, auditorToken, map[string]any{"expectedRevision": 1, "reason": "retired"})
		assertErrorResponse(t, status, body, http.StatusForbidden, protocol.CodeForbidden)
	}
	persisted, err := environment.server.store.ExpertRelease(context.Background(), release.ReleaseID)
	if err != nil || persisted.Status != protocol.ExpertStatusSubmitted || persisted.Revision != 1 {
		t.Fatalf("historical release mutated: %+v err=%v", persisted, err)
	}
}

func TestExpertStoreErrorClassification(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		err  error
		code string
	}{
		{err: store.ErrExpertManifestTooLarge, code: protocol.CodePayloadTooLarge},
		{err: store.ErrExpertDependencyUnsupported, code: protocol.CodeExpertDependencyUnsupported},
		{err: store.ErrExpertVersionConflict, code: protocol.CodeExpertVersionConflict},
		{err: store.ErrExpertSubmissionConflict, code: protocol.CodeIdempotencyConflict},
		{err: store.ErrExpertOwnershipConflict, code: protocol.CodeForbidden},
		{err: store.ErrExpertRevisionConflict, code: protocol.CodeConflict},
		{err: store.ErrExpertReleaseNotFound, code: protocol.CodeNotFound},
		{err: errors.New("database unavailable"), code: protocol.CodeInternalError},
	} {
		if got := expertStoreError(test.err); got.Code != test.code {
			t.Errorf("expertStoreError(%v)=%s; want %s", test.err, got.Code, test.code)
		}
	}
}

func TestExpertAuditHelperDoesNotCopyContent(t *testing.T) {
	t.Parallel()
	environment := newTestEnvironment(t)
	release := protocol.ExpertRelease{ReleaseID: "rel_audit", ExpertID: "exp_audit", Version: "v1", SHA256: strings.Repeat("a", 64), Status: "submitted", Revision: 1, ManifestJSON: `{"secretRole":"do not copy"}`}
	environment.server.recordExpertAudit("connector", "expert.test", "dev_1", "req_1", &release, "", nil)
	entries, _, err := environment.server.store.Audit(context.Background(), store.AuditQuery{Action: "expert.test"})
	if err != nil || len(entries) != 1 {
		t.Fatalf("audit entries=%+v err=%v", entries, err)
	}
	if strings.Contains(string(entries[0].Details), "secretRole") || strings.Contains(string(entries[0].Details), "manifestJson") || !strings.Contains(string(entries[0].Details), release.SHA256) {
		t.Fatalf("audit details=%s", entries[0].Details)
	}
}

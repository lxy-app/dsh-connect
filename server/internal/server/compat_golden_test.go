package server

import (
	"encoding/json"
	"os"
	"testing"
)

const serverCompatFixturePath = "../../../protocol/fixtures/v1/server_compat.json"

type serverCompatFixture struct {
	Version     int `json:"version"`
	RequestHash []struct {
		Name       string `json:"name"`
		Method     string `json:"method"`
		DeviceID   string `json:"deviceId"`
		ParamsJSON string `json:"paramsJson"`
		SHA256     string `json:"sha256"`
	} `json:"requestHash"`
	MobileWireRequestIDs []struct {
		Name          string `json:"name"`
		ActorUserID   string `json:"actorUserId"`
		RequestID     string `json:"requestId"`
		WireRequestID string `json:"wireRequestId"`
	} `json:"mobileWireRequestIds"`
	RestoreMobileRequestID []struct {
		Name        string `json:"name"`
		ActorUserID string `json:"actorUserId"`
		RequestID   string `json:"requestId"`
		Result      string `json:"result"`
		Restored    string `json:"restored"`
	} `json:"restoreMobileRequestId"`
	GoJSON []struct {
		Name  string `json:"name"`
		Value any    `json:"value"`
		JSON  string `json:"json"`
	} `json:"goJson"`
}

func loadServerCompatFixture(t *testing.T) serverCompatFixture {
	t.Helper()
	data, err := os.ReadFile(serverCompatFixturePath)
	if err != nil {
		t.Fatalf("read compatibility fixture: %v", err)
	}
	var fixture serverCompatFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("decode compatibility fixture: %v", err)
	}
	if fixture.Version != 1 {
		t.Fatalf("compatibility fixture version=%d, want 1", fixture.Version)
	}
	if len(fixture.RequestHash) == 0 || len(fixture.MobileWireRequestIDs) == 0 || len(fixture.RestoreMobileRequestID) == 0 || len(fixture.GoJSON) == 0 {
		t.Fatal("compatibility fixture must cover request hashes, mobile wire ids, request id restoration and Go JSON")
	}
	return fixture
}

func TestServerCompatGoldenRestoreMobileRequestID(t *testing.T) {
	for _, testCase := range loadServerCompatFixture(t).RestoreMobileRequestID {
		t.Run(testCase.Name, func(t *testing.T) {
			got := restoreMobileRequestID(json.RawMessage(testCase.Result), testCase.ActorUserID, testCase.RequestID)
			if string(got) != testCase.Restored {
				t.Fatalf("restoreMobileRequestID()=%s, want %s", got, testCase.Restored)
			}
		})
	}
}

func TestServerCompatGoldenRequestHash(t *testing.T) {
	for _, testCase := range loadServerCompatFixture(t).RequestHash {
		t.Run(testCase.Name, func(t *testing.T) {
			params := json.RawMessage(testCase.ParamsJSON)
			if string(params) == "null" {
				params = json.RawMessage(`{}`)
			}
			if got := hashRequest(testCase.Method, testCase.DeviceID, params); got != testCase.SHA256 {
				t.Fatalf("hashRequest()=%s, want %s", got, testCase.SHA256)
			}
		})
	}
}

func TestServerCompatGoldenMobileWireRequestID(t *testing.T) {
	for _, testCase := range loadServerCompatFixture(t).MobileWireRequestIDs {
		t.Run(testCase.Name, func(t *testing.T) {
			if got := mobileWireRequestID(testCase.ActorUserID, testCase.RequestID); got != testCase.WireRequestID {
				t.Fatalf("mobileWireRequestID()=%s, want %s", got, testCase.WireRequestID)
			}
		})
	}
}

func TestServerCompatGoldenGoJSON(t *testing.T) {
	for _, testCase := range loadServerCompatFixture(t).GoJSON {
		t.Run(testCase.Name, func(t *testing.T) {
			encoded, err := json.Marshal(testCase.Value)
			if err != nil {
				t.Fatalf("json.Marshal: %v", err)
			}
			if string(encoded) != testCase.JSON {
				t.Fatalf("json.Marshal()=%s, want %s", encoded, testCase.JSON)
			}
		})
	}
}

package server

import (
	"context"
	"encoding/json"

	"github.com/deepseek/dsh-connect/server/internal/protocol"
)

// connectorExpertSubmissionCreate is retained only to reject authenticated
// legacy WSS writes. The independent expert.creation.* path is unaffected.
func (s *Server) connectorExpertSubmissionCreate(_ context.Context, _, _ string, _ json.RawMessage) (any, *protocol.Error) {
	return nil, errorPtr(protocol.NewError(protocol.CodeMethodNotSupported, "legacy expert submission is retired", false))
}

package agentauth

import (
	"testing"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors/errorstest"
)

func TestErrorCarriesOriginStack(t *testing.T) {
	tooLarge := providerCatalog{load: func(string) ([]byte, error) { return make([]byte, maxCatalogBytes+1), nil }}
	_, err := loadCatalog(tooLarge, "catalog")
	errorstest.RequireOriginStack(t, err, "service/agentauth")
}

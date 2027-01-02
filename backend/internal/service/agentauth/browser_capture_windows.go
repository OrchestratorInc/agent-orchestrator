package agentauth

import (
	"context"
	"errors"
)

func captureBrowser(context.Context, string, func(string)) (command string, stop func(), err error) {
	return "", nil, errors.ErrUnsupported
}
